// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice Kinetiq's HyperCore read precompile and ElysiumCoreWriter, AS WE EXPECT THEM. Neither is published yet
///         (checked Dec 3, 2026: no address, ABI, action ids or callback signature; Kinetiq's docs say they ship in an
///         ArbOS upgrade "about four weeks after mainnet", i.e. around Dec 7). These shapes follow what Kinetiq's docs
///         describe, and HyperEVM's own precompiles and CoreWriter where the docs are silent:
///
///         - reads: "oracle, mark, and spot" prices, "balances and positions"; every response carries the HyperCore
///           block and timestamp, and "contracts should enforce their own freshness bounds";
///         - writes: the contract binds its HyperCore account on the predeploy and emits order intents; a registrar
///           (Kinetiq's signer or our own) signs them as the account's trade-only agent;
///         - results: an opt-in callback to the originating contract, gas prefunded in a HYPE escrow on the predeploy;
///           contracts "should be idempotent" and "deduplicate by intent nonce".
///
///         When Kinetiq publishes the real interfaces, only this file and ElysiumCore's few calls into it change: the
///         pool talks to IHyperCore, never to these.
///
///         Units, as on HyperEVM: prices and sizes x 1e8 (human-readable value times 10^8).
interface IHyperCoreReader {
    /// @notice Hyperliquid's mark price for a perp, x1e8, and the HyperCore time (seconds) it reflects.
    function markPx(uint32 asset) external view returns (uint64 px, uint64 coreTime);

    /// @notice `user`'s position in a perp: signed size x1e8 (long above zero), entry notional x1e8, and the
    ///         HyperCore time it reflects.
    function position(address user, uint32 asset) external view returns (int64 szi, uint64 entryNtl, uint64 coreTime);

    /// @notice `user`'s margin summary, x1e8 (as HyperEVM's accountMarginSummary), and the HyperCore time.
    function marginSummary(address user) external view returns (int64 accountValue, uint64 marginUsed, uint64 ntlPos, uint64 coreTime);
}

interface IElysiumCoreWriter {
    /// @notice Emits an action as an intent for the calling contract's bound HyperCore account; the registrar signs and
    ///         submits it. `action` as HyperEVM's CoreWriter: a version byte (1), a 3-byte action id, abi-encoded args.
    ///         Returns the intent's nonce, which its result carries back.
    function sendIntent(bytes calldata action) external returns (uint64 nonce);

    /// @notice Prefunds the HYPE escrow that pays for result callbacks to the caller.
    function fundCallbacks() external payable;
}

/// @notice What the predeploy calls back with an intent's outcome. For a limit order: `ok`, and abi.encode(filled size
///         x1e8, average price x1e8). The same nonce may arrive more than once: handle it once.
interface IElysiumCoreCallback {
    function onCoreResult(uint64 nonce, bool ok, bytes calldata result) external;
}
