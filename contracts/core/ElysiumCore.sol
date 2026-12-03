// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IHyperCore, IHyperCoreReceiver} from "./IHyperCore.sol";
import {IHyperCoreReader, IElysiumCoreWriter, IElysiumCoreCallback} from "./IElysium.sol";

/// @notice Hyperliquid for the pool through Kinetiq's precompiles, once they ship: the read precompile for marks, the
///         pool account's positions and value; ElysiumCoreWriter for orders, with results by callback. It replaces
///         KeeperCore with no change to the pool (both are IHyperCore).
///
///         What changes in trust: prices, positions and the account's value come from the sequencer's attested reads
///         instead of a keeper's word, so `reconcile` checks every fill against Hyperliquid itself. What doesn't: a
///         registrar still signs the intents as the account's trade-only agent (it can trade, never withdraw; the
///         account is PoolCustody's, on HyperEVM).
///
///         Still from a feeder: cumulative funding. Kinetiq lists prices, balances and positions as reads, not funding
///         (asked). Until a funding read exists, the feeder posts it as KeeperCore's keeper does.
///
///         Built against the interfaces as we expect them (IElysium.sol); the real ones replace those calls only.
contract ElysiumCore is IHyperCore, IElysiumCoreCallback {
    struct AssetConfig {
        uint64 K; // the pool's lots per coin, to turn lots into Hyperliquid sizes and back
        bool listed;
    }

    uint32 internal constant LIMIT_ORDER = 1; // HyperEVM CoreWriter's action id for a limit order
    uint8 internal constant TIF_IOC = 3;
    int256 internal constant E8 = 1e8;

    address public owner;
    address public feeder;
    IHyperCoreReceiver public pool;
    IHyperCoreReader public immutable reader;
    IElysiumCoreWriter public immutable writer;
    /// @notice The pool's HyperCore account: PoolCustody's address on HyperEVM, bound on the predeploy.
    address public immutable account;
    /// @notice The oldest HyperCore read the pool acts on, seconds.
    uint64 public maxAge;

    mapping(uint32 => AssetConfig) public assets;
    mapping(uint32 => int128) public funding;
    uint64 public fundingAt;
    struct Intent {
        uint64 cloid;
        uint32 asset;
    }
    /// @notice Intent nonce -> the pool's order, while its result is owed.
    mapping(uint64 => Intent) public intents;
    /// @notice Results already handled (the predeploy may deliver one more than once).
    mapping(uint64 => bool) public answered;

    event IntentSent(uint64 indexed nonce, uint64 indexed cloid, uint32 asset, bool isBuy, uint64 sz, uint64 limitPx);
    event Answered(uint64 indexed nonce, uint64 indexed cloid, bool ok, uint64 filledLots, uint64 avgPx);
    event Duplicate(uint64 indexed nonce);

    error Unauthorized();
    error Stale();
    error UnknownAsset();
    error UnknownIntent();

    constructor(IHyperCoreReader reader_, IElysiumCoreWriter writer_, address account_, address feeder_, uint64 maxAge_) {
        (owner, reader, writer, account, feeder, maxAge) = (msg.sender, reader_, writer_, account_, feeder_, maxAge_);
    }

    modifier only(address who) {
        if (msg.sender != who) revert Unauthorized();
        _;
    }

    function setPool(IHyperCoreReceiver p) external only(owner) {
        require(address(pool) == address(0), "pool set");
        pool = p;
    }

    /// @notice Lists an asset with the pool's lots per coin. Once per asset: K never changes under open positions.
    function listAsset(uint32 asset, uint64 K) external only(owner) {
        require(!assets[asset].listed && K > 0, "listed");
        assets[asset] = AssetConfig(K, true);
    }

    function setFeeder(address f) external only(owner) { feeder = f; }
    function setMaxAge(uint64 s) external only(owner) { maxAge = s; }

    /// @notice Prefunds the callback escrow on the predeploy (anyone may top it up).
    function fundCallbacks() external payable { writer.fundCallbacks{value: msg.value}(); }

    /// @notice Cumulative funding per coin, usd6, until the read precompile serves it.
    function feedFunding(uint32[] calldata ids, int128[] calldata cumulative) external only(feeder) {
        require(ids.length == cumulative.length, "lengths");
        for (uint256 i; i < ids.length; i++) funding[ids[i]] = cumulative[i];
        fundingAt = uint64(block.timestamp);
    }

    // ── reads ────────────────────────────────────────────────────────────────────────────────────────────────────

    function _fresh(uint64 coreTime) internal view {
        if (coreTime == 0 || block.timestamp > uint256(coreTime) + maxAge) revert Stale();
    }

    /// @notice Hyperliquid's mark, usd6 per coin, from the precompile; refused if older than maxAge.
    function markPx(uint32 asset) external view returns (uint64) {
        if (!assets[asset].listed) revert UnknownAsset();
        (uint64 px, uint64 at) = reader.markPx(asset);
        _fresh(at);
        if (px == 0) revert Stale();
        return px / 100; // x1e8 -> usd6
    }

    function cumulativeFunding(uint32 asset) external view returns (int128) {
        return funding[asset];
    }

    /// @notice The pool account's value, usd6, from its margin summary.
    function accountValue() external view returns (uint256) {
        (int64 v,,, uint64 at) = reader.marginSummary(account);
        _fresh(at);
        return v > 0 ? uint256(uint64(v)) / 100 : 0;
    }

    /// @notice The pool account's position in `asset`, in the pool's lots, rounded toward zero.
    function positionOf(uint32 asset) external view returns (int256) {
        AssetConfig memory a = assets[asset];
        if (!a.listed) revert UnknownAsset();
        (int64 szi,, uint64 at) = reader.position(account, asset);
        _fresh(at);
        return int256(szi) * int256(uint256(a.K)) / E8;
    }

    // ── orders ───────────────────────────────────────────────────────────────────────────────────────────────────

    /// @notice One immediate-or-cancel limit order as an intent; its fill comes back by onCoreResult.
    function placeOrder(uint32 asset, bool isBuy, uint64 lots, uint64 limitPx, uint64 cloid) external only(address(pool)) {
        AssetConfig memory a = assets[asset];
        if (!a.listed) revert UnknownAsset();
        uint64 sz = uint64(uint256(lots) * 1e8 / a.K);
        uint64 px = limitPx * 100; // usd6 -> x1e8 (Hyperliquid's own tick rounding is the registrar's, toward the limit)
        bytes memory action = abi.encodePacked(
            uint8(1), uint24(LIMIT_ORDER), abi.encode(asset, isBuy, px, sz, false, TIF_IOC, uint128(cloid))
        );
        uint64 nonce = writer.sendIntent(action);
        intents[nonce] = Intent(cloid, asset);
        emit IntentSent(nonce, cloid, asset, isBuy, sz, px);
    }

    /// @notice An intent can't be recalled once sent; an immediate-or-cancel order is answered either way, and the
    ///         pool books a late answer as the house's. Nothing to do here.
    function cancelOrder(uint64) external only(address(pool)) {}

    /// @notice An intent's outcome, from the predeploy. Handled once per nonce.
    function onCoreResult(uint64 nonce, bool ok, bytes calldata result) external only(address(writer)) {
        if (answered[nonce]) {
            emit Duplicate(nonce);
            return;
        }
        Intent memory it = intents[nonce];
        uint64 cloid = it.cloid;
        if (cloid == 0) revert UnknownIntent();
        answered[nonce] = true;
        delete intents[nonce];
        uint64 filledLots;
        uint64 avgPx;
        if (ok && result.length >= 64) {
            (uint64 filledSz, uint64 avgPx8) = abi.decode(result, (uint64, uint64));
            filledLots = uint64(uint256(filledSz) * assets[it.asset].K / 1e8);
            avgPx = avgPx8 / 100;
        }
        emit Answered(nonce, cloid, ok, filledLots, avgPx);
        pool.onFill(cloid, filledLots, avgPx);
    }
}
