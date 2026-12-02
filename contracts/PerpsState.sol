// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MarginTree} from "./MarginTree.sol";
import {IHyperCore} from "./core/IHyperCore.sol";

/// @notice The pool's storage, events and shared rules, inherited by both halves of the pool: CloakPerps (notes,
///         positions, claims, admin) and PerpsBatches (the book's fires and the batches to Hyperliquid), which
///         CloakPerps runs by delegatecall on this same storage. Both inherit this contract and nothing else that
///         holds storage, so their layouts are the same by construction.
abstract contract PerpsState is MarginTree {
    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    /// @notice A forced close (a fired cell) accepts up to this much slippage from the mark, and never more than the
    ///         market's gap allowance G (the safety deposit is sized for a G move past the stop).
    uint256 public constant FORCED_SLIP_BPS = 500;
    /// @notice The most items (fired cells, closes, opens) one batch takes: a flush costs bounded gas, however many
    ///         orders wait. Fired cells go first.
    uint256 public constant MAX_BATCH = 48;
    /// @notice A batch Hyperliquid hasn't answered within this long may be expired by anyone (filled 0; a late fill
    ///         becomes the house's, never a trader's).
    uint256 public constant BATCH_TIMEOUT = 120;
    int64 internal constant TP_NONE_LONG = type(int64).max;
    int64 internal constant TP_NONE_SHORT = type(int64).min;

    uint8 internal constant NONE = 0;
    uint8 internal constant PENDING_OPEN = 1;
    uint8 internal constant OPEN = 2;
    uint8 internal constant PENDING_CLOSE = 3;
    uint8 internal constant CLOSED = 4;
    uint8 internal constant CANCELLED = 5;
    uint8 internal constant CLAIMED = 6;

    struct Market {
        bool listed;
        bool closeOnly;
        uint32 asset;
        uint8 maxLev;
        uint16 maxLossBps;
        uint16 gapBps;
        uint16 feeBps;
        uint64 K; // lots per coin
        uint64 bucketWidth; // usd6: the width of a book cell
        uint64 maxPositionLots;
        uint64 maxOpenLots;
        uint64 openLots; // open and pending, both sides
        int128 fLong; // cumulative funding owed per coin by a long, usd6
        int128 fShort;
        int128 fundingSeen;
        uint64 seq; // batches sent
        // the backup fund rule
        uint64 bandWidth; // usd6: a band of stops, about the market's worst 5-second move wide
        uint16 gapLossBps; // what a worst-placed position can lose beyond its deposit: worst 5-second move - G
        // what the pool's Hyperliquid account holds for this market, in lots (long above zero)
        int64 netLots; // the book's positions
        int64 pendingNet; // orders waiting for a batch
        int64 strayLots; // the house's: filled on Hyperliquid for no order (a partial or late fill), sold back next batch
    }

    struct Position {
        uint8 market;
        bool long;
        uint8 state;
        uint32 epoch; // the cell's epoch it joined
        uint64 lots;
        uint64 limitPx;
        uint64 stopPx;
        uint64 tpPx;
        uint64 openFee;
        uint64 entryPx;
        uint64 exitLimit;
        uint64 exitPx;
        int128 fundingOpen;
        int128 fundingClose;
        bytes32 cell;
        int64 band; // the stop band it counts in
        uint32 closeNonce; // close requests made: each ownership proof is for one request
    }

    struct Cell {
        uint64 lots;
        uint32 epoch;
        uint8 market;
        bool long;
        int64 stopCell;
        int64 tpCell;
    }

    struct Fire {
        bool settled;
        uint64 lots;
        uint64 px;
        int128 funding;
    }

    /// @notice Orders waiting for a batch, read from `head`: a flush takes at most MAX_BATCH of them, so a long queue
    ///         never makes a flush too big for a block.
    struct Queue {
        uint256[] opens;
        uint256[] closes;
        bytes32[] fireCells;
        uint32[] fireEpochs;
        uint64 openHead;
        uint64 closeHead;
        uint64 fireHead;
    }

    struct Batch {
        uint256[] opens;
        uint256[] closes;
        bytes32[] fireCells;
        uint32[] fireEpochs;
        bool active;
        bool isBuy;
        uint64 sent;
        uint64 buys;
        uint64 sells;
        uint64 mark;
        uint64 sentAt;
    }

    IHyperCore public immutable core;

    address public owner;

    /// @notice The backup fund, usd6. It takes every fee and records every deficit. Below zero, no market opens.
    int256 public fund;
    /// @notice The float rule: the pool's Hyperliquid account must hold this share of the net positions' value, bps.
    uint16 public floatBps = 2000;

    uint8[] public marketIds;
    mapping(uint8 => Market) public markets;
    mapping(uint256 => Position) public positions;
    mapping(bytes32 => Cell) public cells;
    mapping(bytes32 => mapping(uint32 => Fire)) public fires;
    mapping(uint256 => bool) public nullified;
    /// @notice Lots of stops per (market, side, band).
    mapping(bytes32 => uint64) public bands;
    mapping(uint8 => Queue) internal queues;
    mapping(uint8 => Batch) internal flying;
    /// @notice Batches expired before Hyperliquid answered, by cloid: the lots sent (above zero a buy, below a sell).
    ///         A late answer is booked as the house's stray.
    mapping(uint64 => int64) public expired;

    event MarketListed(uint8 indexed market, uint32 asset);
    event Deposited(uint256 indexed leaf, uint256 amount);
    event OpenRequested(uint256 indexed commit, uint8 indexed market, bool long, uint64 lots, uint64 limitPx, uint64 stopPx, uint64 tpPx);
    event CloseRequested(uint256 indexed commit, uint64 exitLimit);
    event Cancelled(uint256 indexed commit);
    event Opened(uint256 indexed commit, bytes32 indexed cell, uint32 epoch, uint64 entryPx);
    event Closed(uint256 indexed commit, uint64 exitPx);
    event CellFired(bytes32 indexed cell, uint32 epoch, bool byStop, uint64 lots);
    event FireSettled(bytes32 indexed cell, uint32 epoch, uint64 px);
    event FireRetried(bytes32 indexed cell, uint32 epoch);
    event BatchSent(uint8 indexed market, uint64 cloid, bool isBuy, uint64 lots, uint64 limitPx);
    event BatchSettled(uint8 indexed market, uint64 cloid, uint64 px, uint64 filled, int64 stray);
    event BatchExpired(uint8 indexed market, uint64 cloid);
    event LateFill(uint8 indexed market, uint64 cloid, uint64 filledLots, uint64 avgPx);
    event Claimed(uint256 indexed commit, uint256 newLeaf, uint256 gain, uint256 loss, uint256 deficit);
    event Spent(uint256 indexed nullifier, address to, uint256 amount);
    /// @notice A new note's details (amount or deposit, salt), encrypted to its owner, so any device can find its notes
    ///         again from the chain with the owner's key. The contract never reads it.
    event Memo(uint256 indexed note, bytes data);

    error Unauthorized();
    error BadProof();
    error BadState();
    error UnknownRoot();
    error Spent_();
    error MarketClosed();
    error TooLarge();
    error NotReached();
    error InFlight();
    error FundShort();
    error FloatShort();
    error BadParams();

    constructor(IHyperCore core_) {
        core = core_;
    }

    // ------------------------------------------------------------------------------------------------------------
    // Shared rules
    // ------------------------------------------------------------------------------------------------------------

    /// @notice The open fee the contract charges an order, usd6: lots * px * feeBps / (1e4 * K), rounded up.
    function openFeeOf(uint8 id, uint64 lots, uint64 px) public view returns (uint64) {
        Market storage m = markets[id];
        uint256 n = uint256(lots) * px * m.feeBps;
        uint256 d = 10_000 * uint256(m.K);
        return uint64((n + d - 1) / d);
    }

    function _bandKey(uint8 id, bool long, int64 band) internal pure returns (bytes32) {
        return keccak256(abi.encode(id, long, band));
    }

    function _addToBand(uint8 id, bool long, int64 band, uint64 lots) internal {
        bands[_bandKey(id, long, band)] += lots;
    }

    function _removeFromBand(uint8 id, bool long, int64 band, uint64 lots) internal {
        bytes32 k = _bandKey(id, long, band);
        uint64 have = bands[k];
        bands[k] = have > lots ? have - lots : 0;
    }

    function _bandOfCell(Market storage m, Cell storage c) internal view returns (int64) {
        return int64(_floorDiv(int256(c.stopCell) * int256(uint256(m.bucketWidth)), int256(uint256(m.bandWidth))));
    }

    function _cancelOpen(uint256 commit, Position storage p) internal {
        Market storage m = markets[p.market];
        p.state = CANCELLED;
        m.openLots -= p.lots;
        m.pendingNet -= p.long ? int64(p.lots) : -int64(p.lots);
        _removeFromBand(p.market, p.long, p.band, p.lots);
        emit Cancelled(commit);
    }

    /// @dev A close that couldn't go: the position rejoins its cell, in the cell's current epoch (if the cell fired
    ///      meanwhile, the fire didn't include it, and it waits for the next one).
    function _reopen(uint256 commit, Position storage p) internal {
        p.state = OPEN;
        Cell storage cell = cells[p.cell];
        cell.lots += p.lots;
        p.epoch = cell.epoch;
        emit Cancelled(commit);
    }

    function _pokeFunding(uint8 id) internal {
        Market storage m = markets[id];
        int128 now_ = core.cumulativeFunding(m.asset);
        int128 d = now_ - m.fundingSeen;
        if (d == 0) return;
        m.fLong += d;
        m.fShort -= d;
        m.fundingSeen = now_;
    }

    function _ceilDiv(int256 a, int256 b) internal pure returns (int256) {
        int256 q = a / b;
        return (a % b != 0 && (a > 0) == (b > 0)) ? q + 1 : q;
    }

    function _floorDiv(int256 a, int256 b) internal pure returns (int256) {
        int256 q = a / b;
        return (a % b != 0 && (a < 0) != (b < 0)) ? q - 1 : q;
    }
}
