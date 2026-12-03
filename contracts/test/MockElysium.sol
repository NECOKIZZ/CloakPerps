// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IHyperCoreReader, IElysiumCoreWriter, IElysiumCoreCallback} from "../core/IElysium.sol";

/// @notice A stand-in for Kinetiq's read precompile and ElysiumCoreWriter, behaving as their docs describe (IElysium.sol):
///         reads stamped with a HyperCore time; intents queued with a nonce; results delivered to the caller by
///         callback, paid from a prefunded escrow, possibly more than once. `execute` plays the registrar and
///         HyperCore: it fills an intent at a price and updates the account's position.
contract MockElysium is IHyperCoreReader, IElysiumCoreWriter {
    struct Pending {
        address from;
        bytes action;
        bool done;
    }

    mapping(uint32 => uint64) public marks; // x1e8
    mapping(address => mapping(uint32 => int64)) public sizes; // x1e8
    mapping(address => int64) public values; // x1e8
    mapping(address => uint256) public escrow;
    uint64 public coreTime;
    Pending[] public intents;

    event Intent(uint64 indexed nonce, address indexed from, bytes action);

    constructor() { coreTime = uint64(block.timestamp); }

    // ── reads ──
    function setMark(uint32 asset, uint64 px8) external { (marks[asset], coreTime) = (px8, uint64(block.timestamp)); }
    function setValue(address user, int64 v8) external { (values[user], coreTime) = (v8, uint64(block.timestamp)); }
    function touch() external { coreTime = uint64(block.timestamp); }
    /// @notice Someone trading the account outside the pool (a stolen agent key), for tests.
    function tamper(address user, uint32 asset, int64 sz8) external { sizes[user][asset] += sz8; }

    function markPx(uint32 asset) external view returns (uint64, uint64) { return (marks[asset], coreTime); }
    function position(address user, uint32 asset) external view returns (int64, uint64, uint64) { return (sizes[user][asset], 0, coreTime); }
    function marginSummary(address user) external view returns (int64, uint64, uint64, uint64) { return (values[user], 0, 0, coreTime); }

    // ── writes ──
    function fundCallbacks() external payable { escrow[msg.sender] += msg.value; }

    function sendIntent(bytes calldata action) external returns (uint64 nonce) {
        nonce = uint64(intents.length + 1);
        intents.push(Pending(msg.sender, action, false));
        emit Intent(nonce, msg.sender, action);
    }

    function intentCount() external view returns (uint256) { return intents.length; }

    /// @notice The registrar placed intent `nonce` and HyperCore filled `share` bps of it at `px8` (an IOC: the rest is
    ///         cancelled). The account's position moves, and the result goes back by callback (twice if `twice`).
    function execute(uint64 nonce, uint16 shareBps, uint64 px8, bool twice) external {
        Pending storage p = intents[nonce - 1];
        require(!p.done, "done");
        p.done = true;
        require(escrow[p.from] > 0, "no callback escrow");
        bytes memory args = new bytes(p.action.length - 4);
        for (uint256 i; i < args.length; i++) args[i] = p.action[i + 4];
        (uint32 asset, bool isBuy, uint64 limit, uint64 sz,,,) = abi.decode(args, (uint32, bool, uint64, uint64, bool, uint8, uint128));
        bool fills = isBuy ? px8 <= limit : px8 >= limit;
        uint64 filled = fills ? uint64(uint256(sz) * shareBps / 10_000) : 0;
        if (filled > 0) sizes[p.from == address(0) ? address(0) : _account(p.from)][asset] += isBuy ? int64(filled) : -int64(filled);
        bytes memory result = abi.encode(filled, filled > 0 ? px8 : uint64(0));
        IElysiumCoreCallback(p.from).onCoreResult(nonce, true, result);
        if (twice) IElysiumCoreCallback(p.from).onCoreResult(nonce, true, result);
    }

    /// @notice The HyperCore account a contract bound on the predeploy (here: set by the test).
    mapping(address => address) public bound;
    function bind(address user) external { bound[msg.sender] = user; }
    function bindFor(address writerUser, address account) external { bound[writerUser] = account; }
    function _account(address from) internal view returns (address) { return bound[from] == address(0) ? from : bound[from]; }
}
