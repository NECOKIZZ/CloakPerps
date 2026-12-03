// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IHyperCore, IHyperCoreReceiver} from "./IHyperCore.sol";

/// @notice Hyperliquid for the pool through a keeper, the way Kinetiq's ElysiumCoreWriter will work (a contract emits
///         an order intent; a keeper holding the account's trade-only agent key places it on Hyperliquid; the result
///         comes back to the contract): here on Hyperliquid testnet, until ElysiumCoreWriter ships.
///
///         The keeper also feeds what the HyperCore read precompile will give: marks, funding, and the pool account's
///         value. A feed older than `maxAge` stops the pool (no mark), rather than let it run on old prices.
///
///         Trust, stated plainly: the keeper reports fills and prices. On testnet that's the operator. ElysiumCoreWriter
///         keeps the same shape, with the sequencer attesting prices instead.
contract KeeperCore is IHyperCore {
    struct Asset {
        uint64 mark; // usd6 per coin
        int128 funding; // cumulative, usd6 per coin owed by a long
    }

    address public owner;
    address public keeper;
    IHyperCoreReceiver public pool;
    uint64 public maxAge;
    uint64 public fedAt;
    uint256 public accountValue;
    mapping(uint32 => Asset) public assets;
    /// @notice The pool account's positions as the keeper last read them from Hyperliquid, in the pool's lots.
    mapping(uint32 => int256) public positions;
    uint64 public positionsAt;
    /// @notice Orders the pool placed that the keeper hasn't reported yet.
    mapping(uint64 => bool) public open;
    /// @notice Orders the pool expired before the keeper reported them: never placed from now on, but a fill that did
    ///         happen is still reported (the pool books it as the house's).
    mapping(uint64 => bool) public expired;

    event OrderIntent(uint64 indexed cloid, uint32 asset, bool isBuy, uint64 lots, uint64 limitPx);
    event Filled(uint64 indexed cloid, uint64 filledLots, uint64 avgPx);
    event Fed(uint64 at, uint256 accountValue);
    event Expired(uint64 indexed cloid);

    error Unauthorized();
    error Stale();
    error UnknownOrder();

    constructor(address keeper_, uint64 maxAge_) {
        owner = msg.sender;
        keeper = keeper_;
        maxAge = maxAge_;
    }

    modifier only(address who) {
        if (msg.sender != who) revert Unauthorized();
        _;
    }

    /// @notice Once: the pool this adapter serves.
    function setPool(IHyperCoreReceiver p) external only(owner) {
        require(address(pool) == address(0), "pool set");
        pool = p;
    }

    function setKeeper(address k) external only(owner) {
        keeper = k;
    }

    function setMaxAge(uint64 s) external only(owner) {
        maxAge = s;
    }

    /// @notice The keeper's feed: marks and cumulative funding for some assets, and the pool account's value.
    function feed(uint32[] calldata ids, uint64[] calldata marks, int128[] calldata fundings, uint256 value) external only(keeper) {
        require(ids.length == marks.length && ids.length == fundings.length, "lengths");
        for (uint256 i; i < ids.length; i++) {
            require(marks[i] > 0, "no mark");
            assets[ids[i]] = Asset(marks[i], fundings[i]);
        }
        accountValue = value;
        fedAt = uint64(block.timestamp);
        emit Fed(fedAt, value);
    }

    /// @notice The keeper's read of the pool account's positions on Hyperliquid, in the pool's lots. With the read
    ///         precompile the pool reads them itself; until then the keeper's word is what `reconcile` checks.
    function feedPositions(uint32[] calldata ids, int256[] calldata lots) external only(keeper) {
        require(ids.length == lots.length, "lengths");
        for (uint256 i; i < ids.length; i++) positions[ids[i]] = lots[i];
        positionsAt = uint64(block.timestamp);
    }

    function positionOf(uint32 asset) external view returns (int256) {
        if (block.timestamp > positionsAt + maxAge) revert Stale();
        return positions[asset];
    }

    function markPx(uint32 asset) external view returns (uint64) {
        if (block.timestamp > fedAt + maxAge) revert Stale();
        uint64 m = assets[asset].mark;
        if (m == 0) revert Stale();
        return m;
    }

    function cumulativeFunding(uint32 asset) external view returns (int128) {
        return assets[asset].funding;
    }

    function placeOrder(uint32 asset, bool isBuy, uint64 lots, uint64 limitPx, uint64 cloid) external only(address(pool)) {
        open[cloid] = true;
        emit OrderIntent(cloid, asset, isBuy, lots, limitPx);
    }

    function cancelOrder(uint64 cloid) external only(address(pool)) {
        if (!open[cloid]) return;
        delete open[cloid];
        expired[cloid] = true;
        emit Expired(cloid);
    }

    /// @notice What Hyperliquid filled of order `cloid` (immediate-or-cancel: final once reported). For an expired
    ///         order, only a fill that did happen is worth reporting.
    function report(uint64 cloid, uint64 filledLots, uint64 avgPx) external only(keeper) {
        if (open[cloid]) delete open[cloid];
        else if (expired[cloid]) delete expired[cloid];
        else revert UnknownOrder();
        emit Filled(cloid, filledLots, avgPx);
        pool.onFill(cloid, filledLots, avgPx);
    }
}
