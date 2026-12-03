// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice What Cloaked Perps needs from Hyperliquid, through Kinetiq's HyperCore precompile (reads) and
///         ElysiumCoreWriter (orders). Neither interface is published yet (docs/SPEC.md, section 9), so the pool talks
///         to this adapter, and a mock stands in for it until they ship.
///
///         Units are the pool's: prices in usd6 per coin, sizes in lots of the pool's market (K lots per coin).
interface IHyperCore {
    /// @notice Hyperliquid's mark price for `asset`.
    function markPx(uint32 asset) external view returns (uint64);

    /// @notice Hyperliquid's cumulative funding for `asset`: usd6 per coin owed by a long since a fixed origin (above
    ///         zero: longs have paid). The pool charges each side the change in it.
    function cumulativeFunding(uint32 asset) external view returns (int128);

    /// @notice What the pool's Hyperliquid account is worth, usd6: the float the pool's positions are margined by.
    function accountValue() external view returns (uint256);

    /// @notice The pool account's actual position in `asset` on Hyperliquid, in the pool's lots (long above zero).
    ///         The pool checks it against its own books (`reconcile`): with the read precompile this is what makes
    ///         fills trustless, since a keeper or agent that misreports, or trades the account itself, shows up here.
    function positionOf(uint32 asset) external view returns (int256);

    /// @notice Places one immediate-or-cancel order for the pool's account. The fill comes back later, by
    ///         `IHyperCoreReceiver.onFill`, as on ElysiumCoreWriter (not atomic).
    function placeOrder(uint32 asset, bool isBuy, uint64 lots, uint64 limitPx, uint64 cloid) external;

    /// @notice The pool gave up waiting for order `cloid` (the batch expired). Don't place it if it isn't out yet; if
    ///         it was, its fill still comes back by `onFill`, and the pool books it as the house's.
    function cancelOrder(uint64 cloid) external;
}

interface IHyperCoreReceiver {
    /// @notice The fill of order `cloid`: how many lots filled, at what average price.
    function onFill(uint64 cloid, uint64 filledLots, uint64 avgPx) external;
}
