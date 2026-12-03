// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IHyperCore, IHyperCoreReceiver} from "../core/IHyperCore.sol";

/// @notice A stand-in for Hyperliquid in tests: a settable mark and funding per asset, orders that fill at the mark
///         plus a settable slippage (or not at all, past their limit), and the pool's account as Hyperliquid would
///         keep it: its net position per asset and its cash.
contract MockHyperCore is IHyperCore {
    struct Asset {
        uint64 mark;
        int128 funding;
        uint64 K;
        int256 position; // lots, the pool account's net
        int256 cost; // usd6 x K: what the position cost, to work out PnL
    }

    mapping(uint32 => Asset) public assets;
    /// @notice The pool account's value (the float), usd6.
    uint256 public accountValue = 10_000_000e6;
    /// @notice The share of each order that fills, bps (to test partial fills).
    uint16 public fillShareBps = 10_000;
    /// @notice Who may set prices and funding: on testnet, the keeper copying Hyperliquid's real ones ("paper
    ///         Hyperliquid").
    address public feeder;

    constructor() { feeder = msg.sender; }

    modifier onlyFeeder() {
        require(msg.sender == feeder, "not the feeder");
        _;
    }

    function setFeeder(address f) external onlyFeeder { feeder = f; }
    uint16 public slipBps;
    /// @notice Fill orders later, when `deliver` is called, instead of at once.
    bool public deferred;
    struct Pending { address to; uint64 cloid; uint64 lots; uint64 px; }
    Pending[] internal pending;

    function setAsset(uint32 asset, uint64 mark, uint64 K) external onlyFeeder {
        assets[asset].mark = mark;
        assets[asset].K = K;
    }

    function setMark(uint32 asset, uint64 mark) external onlyFeeder { assets[asset].mark = mark; }
    function setFunding(uint32 asset, int128 cumulative) external onlyFeeder { assets[asset].funding = cumulative; }
    function setSlip(uint16 bps) external onlyFeeder { slipBps = bps; }
    function setAccountValue(uint256 v) external onlyFeeder { accountValue = v; }
    function setFillShare(uint16 bps) external onlyFeeder { fillShareBps = bps; }
    function setDeferred(bool on) external onlyFeeder { deferred = on; }

    function markPx(uint32 asset) external view returns (uint64) { return assets[asset].mark; }
    function positionOf(uint32 asset) external view returns (int256) { return assets[asset].position; }
    /// @notice Someone else trading the pool's account (a stolen agent key), for tests.
    function tamper(uint32 asset, int256 lots) external onlyFeeder { assets[asset].position += lots; }
    function cumulativeFunding(uint32 asset) external view returns (int128) { return assets[asset].funding; }

    function placeOrder(uint32 asset, bool isBuy, uint64 lots, uint64 limitPx, uint64 cloid) external {
        Asset storage a = assets[asset];
        uint256 px = isBuy ? uint256(a.mark) * (10_000 + slipBps) / 10_000 : uint256(a.mark) * (10_000 - slipBps) / 10_000;
        bool fills = isBuy ? px <= limitPx : px >= limitPx;
        uint64 filled = fills ? uint64(uint256(lots) * fillShareBps / 10_000) : 0;
        if (fills) {
            a.position += isBuy ? int256(uint256(filled)) : -int256(uint256(filled));
            a.cost += (isBuy ? int256(1) : int256(-1)) * int256(uint256(filled) * px);
        }
        if (deferred) pending.push(Pending(msg.sender, cloid, filled, uint64(px)));
        else IHyperCoreReceiver(msg.sender).onFill(cloid, filled, uint64(px));
    }

    /// @notice Hyperliquid fills at once, so there's nothing to hold back: a deferred fill is still delivered.
    function cancelOrder(uint64) external {}

    function deliver() external {
        for (uint256 i; i < pending.length; i++) {
            Pending memory p = pending[i];
            IHyperCoreReceiver(p.to).onFill(p.cloid, p.lots, p.px);
        }
        delete pending;
    }

    /// @notice The pool account's unrealized PnL on `asset` at the mark, in usd6 (funding left out).
    function pnl(uint32 asset) external view returns (int256) {
        Asset storage a = assets[asset];
        return (a.position * int256(uint256(a.mark)) - a.cost) / int256(uint256(a.K));
    }
}
