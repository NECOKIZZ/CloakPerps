// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PoseidonT5} from "poseidon-solidity/PoseidonT5.sol";
import {MarginTree} from "./MarginTree.sol";
import {IHyperCore, IHyperCoreReceiver} from "./core/IHyperCore.sol";

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

interface IOpenVerifier {
    function verifyProof(uint256[2] calldata, uint256[2][2] calldata, uint256[2] calldata, uint256[16] calldata) external view returns (bool);
}

interface IOwnVerifier {
    function verifyProof(uint256[2] calldata, uint256[2][2] calldata, uint256[2] calldata, uint256[8] calldata) external view returns (bool);
}

interface IClaimVerifier {
    function verifyProof(uint256[2] calldata, uint256[2][2] calldata, uint256[2] calldata, uint256[11] calldata) external view returns (bool);
}

interface ISpendVerifier {
    function verifyProof(uint256[2] calldata, uint256[2][2] calldata, uint256[2] calldata, uint256[5] calldata) external view returns (bool);
}

/// @title Cloaked Perps (testnet)
/// @notice Private perps on Hyperliquid's book (docs/SPEC.md, docs/PROTOCOL.md).
///
///         Money lives as private margin notes in a Merkle tree. Opening a position spends one into a position note:
///         its order is public (the books need it), its deposit and owner are not. Orders queue per market and go to
///         Hyperliquid as one net order per batch; the fill sets every order's entry. Each open position sits in a
///         cell of the public book, keyed by its stop (shifted by funding) and its take-profit: when the mark reaches
///         either, anyone may fire the cell and its whole size closes in the next batch. A closed position is claimed
///         into a new margin note; what its deposit can't cover, the backup fund pays.
///
///         Three guards keep one trader's loss from reaching another's money:
///         - every position's stop and safety deposit, proven at open (circuits/lib/rules.circom);
///         - the backup fund rule: stops are counted in price bands as wide as the market's worst 5-second move, and an
///           open is refused if a gap through two neighbouring bands could cost more than the fund holds;
///         - the float rule: an open is refused if the pool's Hyperliquid account couldn't margin the net position.
contract CloakPerps is MarginTree, IHyperCoreReceiver {
    uint256 internal constant FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617;
    /// @notice A forced close (a fired cell) accepts up to this much slippage from the mark.
    uint256 public constant FORCED_SLIP_BPS = 500;
    int64 internal constant TP_NONE_LONG = type(int64).max;
    int64 internal constant TP_NONE_SHORT = type(int64).min;

    uint8 internal constant NONE = 0;
    uint8 internal constant PENDING_OPEN = 1;
    uint8 internal constant OPEN = 2;
    uint8 internal constant PENDING_CLOSE = 3;
    uint8 internal constant CLOSED = 4;
    uint8 internal constant CANCELLED = 5;
    uint8 internal constant CLAIMED = 6;

    struct Proof {
        uint256[2] a;
        uint256[2][2] b;
        uint256[2] c;
    }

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
        int64 strayLots; // the house's: filled for orders that couldn't take it (a partial fill), sold back next batch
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
        int64 house; // the house's part: sells back its stray (signed: above zero buys)
    }

    IERC20 public immutable usdc;
    IHyperCore public immutable core;
    IOpenVerifier public immutable openVerifier;
    IOwnVerifier public immutable ownVerifier;
    IClaimVerifier public immutable claimVerifier;
    ISpendVerifier public immutable spendVerifier;
    address public owner;

    /// @notice The backup fund, usd6. It takes every fee and pays every deficit. Below zero, no market opens.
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
    mapping(uint8 => Batch) internal collecting;
    mapping(uint8 => Batch) internal flying;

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

    constructor(IERC20 usdc_, IHyperCore core_, IOpenVerifier o, IOwnVerifier w, IClaimVerifier c, ISpendVerifier s) {
        usdc = usdc_;
        core = core_;
        openVerifier = o;
        ownVerifier = w;
        claimVerifier = c;
        spendVerifier = s;
        owner = msg.sender;
    }

    // ------------------------------------------------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------------------------------------------------

    function listMarket(uint8 id, Market calldata m) external {
        if (msg.sender != owner) revert Unauthorized();
        // 10x at most at launch, whatever the market.
        if (m.maxLev < 1 || m.maxLev > 10 || m.K == 0 || m.bucketWidth == 0 || m.bandWidth < m.bucketWidth || m.maxLossBps > 8000 || m.gapBps >= 10_000) revert BadParams();
        Market storage s = markets[id];
        bool relist = s.listed;
        if (!relist) marketIds.push(id);
        // What the pool has learnt stays; only the parameters change.
        Market memory keep = s;
        markets[id] = m;
        s.listed = true;
        if (relist) {
            (s.openLots, s.fLong, s.fShort, s.fundingSeen, s.seq) = (keep.openLots, keep.fLong, keep.fShort, keep.fundingSeen, keep.seq);
            (s.netLots, s.pendingNet, s.strayLots) = (keep.netLots, keep.pendingNet, keep.strayLots);
        } else {
            (s.openLots, s.fLong, s.fShort, s.fundingSeen, s.seq) = (0, 0, 0, core.cumulativeFunding(m.asset), 0);
            (s.netLots, s.pendingNet, s.strayLots) = (0, 0, 0);
        }
        emit MarketListed(id, m.asset);
    }

    function setCloseOnly(uint8 id, bool on) external {
        if (msg.sender != owner) revert Unauthorized();
        markets[id].closeOnly = on;
    }

    function setFloatBps(uint16 bps) external {
        if (msg.sender != owner) revert Unauthorized();
        if (bps < 500) revert BadParams();
        floatBps = bps;
    }

    /// @notice Anyone may add to the backup fund.
    function donate(uint256 amount) external {
        require(usdc.transferFrom(msg.sender, address(this), amount));
        fund += int256(amount);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Margin in and out
    // ------------------------------------------------------------------------------------------------------------

    /// @notice USDC in, as a margin note for `ownerPk`. The deposit (amount, depositor) is public, as any deposit is.
    function deposit(uint256 amount, uint256 ownerPk, uint256 salt, bytes calldata memo) external returns (uint256 leaf) {
        if (amount == 0 || amount >= 2 ** 48 || ownerPk >= FIELD || salt >= FIELD) revert BadParams();
        require(usdc.transferFrom(msg.sender, address(this), amount));
        leaf = PoseidonT5.hash([uint256(1), amount, ownerPk, salt]);
        _insert(leaf);
        emit Deposited(leaf, amount);
        emit Memo(leaf, memo);
    }

    /// @notice A margin note out: `amountOut` to `to`, the rest as a change note.
    function spend(Proof calldata p, uint256 root_, uint256 nullifier, uint256 changeCommit, uint256 amountOut, address to, bytes calldata changeMemo) external {
        if (!isKnownRoot(root_)) revert UnknownRoot();
        if (nullified[nullifier]) revert Spent_();
        uint256[5] memory pub = [root_, nullifier, changeCommit, amountOut, uint256(uint160(to))];
        if (!spendVerifier.verifyProof(p.a, p.b, p.c, pub)) revert BadProof();
        nullified[nullifier] = true;
        _insert(changeCommit);
        emit Memo(changeCommit, changeMemo);
        require(usdc.transfer(to, amountOut));
        emit Spent(nullifier, to, amountOut);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Positions
    // ------------------------------------------------------------------------------------------------------------

    struct OpenArgs {
        uint256 root;
        uint256 nullifier;
        uint256 changeCommit;
        uint256 positionCommit;
        uint8 market;
        bool long;
        uint64 lots;
        uint64 limitPx;
        uint64 stopPx;
        uint64 tpPx;
    }

    /// @notice The open fee the contract charges an order, usd6: lots * limit * feeBps / (1e4 * K), rounded up.
    function openFeeOf(uint8 id, uint64 lots, uint64 px) public view returns (uint64) {
        Market storage m = markets[id];
        uint256 n = uint256(lots) * px * m.feeBps;
        uint256 d = 10_000 * uint256(m.K);
        return uint64((n + d - 1) / d);
    }

    function open(Proof calldata p, OpenArgs calldata o, bytes calldata changeMemo, bytes calldata positionMemo) external {
        Market storage m = markets[o.market];
        if (!m.listed || m.closeOnly || fund < 0) revert MarketClosed();
        if (o.lots > m.maxPositionLots || m.openLots + o.lots > m.maxOpenLots) revert TooLarge();
        if (!isKnownRoot(o.root)) revert UnknownRoot();
        if (nullified[o.nullifier]) revert Spent_();
        if (positions[o.positionCommit].state != NONE) revert BadState();
        uint64 fee = openFeeOf(o.market, o.lots, o.limitPx);
        uint256[16] memory pub = [
            o.root, o.nullifier, o.changeCommit, o.positionCommit, uint256(o.market), o.long ? 1 : 0, o.lots,
            o.limitPx, o.stopPx, o.tpPx, fee, m.K, m.maxLev, m.maxLossBps, m.gapBps, m.feeBps
        ];
        if (!openVerifier.verifyProof(p.a, p.b, p.c, pub)) revert BadProof();
        nullified[o.nullifier] = true;
        _insert(o.changeCommit);
        emit Memo(o.changeCommit, changeMemo);
        emit Memo(o.positionCommit, positionMemo);
        Position storage pos = positions[o.positionCommit];
        pos.market = o.market;
        pos.long = o.long;
        pos.state = PENDING_OPEN;
        pos.lots = o.lots;
        pos.limitPx = o.limitPx;
        pos.stopPx = o.stopPx;
        pos.tpPx = o.tpPx;
        pos.openFee = fee;
        m.openLots += o.lots;
        m.pendingNet += o.long ? int64(o.lots) : -int64(o.lots);
        pos.band = int64(uint64(o.stopPx / m.bandWidth));
        _addToBand(o.market, o.long, pos.band, o.lots);
        _checkFund(o.market, o.long, pos.band);
        _checkFloat();
        collecting[o.market].opens.push(o.positionCommit);
        emit OpenRequested(o.positionCommit, o.market, o.long, o.lots, o.limitPx, o.stopPx, o.tpPx);
    }

    /// @notice The `action` an ownership proof binds for a close at `exitLimit`.
    function closeAction(uint256 commit, uint64 exitLimit) public view returns (uint256) {
        return uint256(keccak256(abi.encode("close", block.chainid, address(this), commit, exitLimit))) % FIELD;
    }

    /// @notice Close an open position at `exitLimit` or better, in the next batch.
    function requestClose(Proof calldata p, uint256 commit, uint64 exitLimit) external {
        Position storage pos = positions[commit];
        if (pos.state != OPEN) revert BadState();
        Cell storage cell = cells[pos.cell];
        if (cell.epoch != pos.epoch) revert BadState(); // fired already: claim it instead
        uint256[8] memory pub = [
            commit, uint256(pos.market), pos.long ? 1 : 0, pos.lots, pos.limitPx, pos.stopPx, pos.tpPx,
            closeAction(commit, exitLimit)
        ];
        if (!ownVerifier.verifyProof(p.a, p.b, p.c, pub)) revert BadProof();
        cell.lots -= pos.lots;
        pos.state = PENDING_CLOSE;
        pos.exitLimit = exitLimit;
        collecting[pos.market].closes.push(commit);
        emit CloseRequested(commit, exitLimit);
    }

    /// @notice Fire a cell whose stop (`byStop`) or take-profit the mark has reached: its whole size closes in the next
    ///         batch. Anyone may call it.
    function fire(bytes32 key, bool byStop) external {
        Cell storage c = cells[key];
        if (c.lots == 0) revert BadState();
        _pokeFunding(c.market);
        Market storage m = markets[c.market];
        int256 mark = int256(uint256(core.markPx(m.asset)));
        int256 w = int256(uint256(m.bucketWidth));
        bool reached;
        if (byStop) {
            reached = c.long ? mark <= int256(c.stopCell) * w + m.fLong : mark >= int256(c.stopCell) * w - m.fShort;
        } else {
            reached = c.long ? (c.tpCell != TP_NONE_LONG && mark >= int256(c.tpCell) * w)
                : (c.tpCell != TP_NONE_SHORT && mark <= int256(c.tpCell) * w);
        }
        if (!reached) revert NotReached();
        Batch storage b = collecting[c.market];
        b.fireCells.push(key);
        b.fireEpochs.push(c.epoch);
        fires[key][c.epoch].lots = c.lots;
        emit CellFired(key, c.epoch, byStop, c.lots);
        c.epoch++;
        c.lots = 0;
    }

    // ------------------------------------------------------------------------------------------------------------
    // The guards: the backup fund rule and the float rule
    // ------------------------------------------------------------------------------------------------------------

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

    /// @notice What a gap through `band` and a neighbour could cost the fund, usd6: the bigger pair of neighbouring
    ///         bands, at the mark, times what a worst-placed position loses beyond its deposit.
    function gapExposure(uint8 id, bool long, int64 band) public view returns (uint256) {
        Market storage m = markets[id];
        if (m.gapLossBps == 0) return 0;
        uint256 here = bands[_bandKey(id, long, band)];
        uint256 below = bands[_bandKey(id, long, band - 1)];
        uint256 above = bands[_bandKey(id, long, band + 1)];
        uint256 lots = here + (below > above ? below : above);
        return lots * core.markPx(m.asset) / m.K * m.gapLossBps / 10_000;
    }

    function _checkFund(uint8 id, bool long, int64 band) internal view {
        if (int256(gapExposure(id, long, band)) > fund) revert FundShort();
    }

    /// @notice What the pool's Hyperliquid account must hold for the book as it stands (positions, orders waiting,
    ///         and the house's), usd6.
    function floatNeeded() public view returns (uint256 need) {
        for (uint256 i; i < marketIds.length; i++) {
            Market storage m = markets[marketIds[i]];
            int256 net = int256(m.netLots) + m.pendingNet + m.strayLots;
            uint256 abs = uint256(net < 0 ? -net : net);
            if (abs == 0) continue;
            need += abs * core.markPx(m.asset) / m.K * floatBps / 10_000;
        }
    }

    function _checkFloat() internal view {
        if (floatNeeded() > core.accountValue()) revert FloatShort();
    }

    // ------------------------------------------------------------------------------------------------------------
    // Batches
    // ------------------------------------------------------------------------------------------------------------

    /// @notice Sends a market's collected orders as one net order. Anyone may call it. One batch flies at a time.
    function flush(uint8 id) external {
        Batch storage b = flying[id];
        if (b.active) revert InFlight();
        _pokeFunding(id);
        Market storage m = markets[id];
        uint64 mark = core.markPx(m.asset);
        Batch storage c = collecting[id];

        // Voluntary orders the mark has already moved past are taken out now, so the fill can't break their limits:
        // the net side's limits bound the order sent, and the other side only gains from it.
        uint256 buys;
        uint256 sells;
        uint64 buyLimit = type(uint64).max;
        uint64 sellLimit = 0;
        for (uint256 i; i < c.opens.length; i++) {
            Position storage p = positions[c.opens[i]];
            if (p.long ? mark > p.limitPx : mark < p.limitPx) {
                _cancelOpen(c.opens[i], p);
                continue;
            }
            b.opens.push(c.opens[i]);
            if (p.long) { buys += p.lots; if (p.limitPx < buyLimit) buyLimit = p.limitPx; }
            else { sells += p.lots; if (p.limitPx > sellLimit) sellLimit = p.limitPx; }
        }
        for (uint256 i; i < c.closes.length; i++) {
            Position storage p = positions[c.closes[i]];
            if (p.long ? mark < p.exitLimit : mark > p.exitLimit) {
                _reopen(c.closes[i], p);
                continue;
            }
            b.closes.push(c.closes[i]);
            if (p.long) { sells += p.lots; if (p.exitLimit > sellLimit) sellLimit = p.exitLimit; }
            else { buys += p.lots; if (p.exitLimit < buyLimit) buyLimit = p.exitLimit; }
        }
        for (uint256 i; i < c.fireCells.length; i++) {
            b.fireCells.push(c.fireCells[i]);
            b.fireEpochs.push(c.fireEpochs[i]);
            uint64 lots = fires[c.fireCells[i]][c.fireEpochs[i]].lots;
            if (cells[c.fireCells[i]].long) sells += lots; else buys += lots;
        }
        // The house sells back what a partial fill left it.
        if (m.strayLots != 0) {
            b.house = -m.strayLots;
            if (b.house > 0) buys += uint64(b.house); else sells += uint64(-b.house);
        }
        bool forced = c.fireCells.length > 0 || b.house != 0;
        delete collecting[id];
        if (b.opens.length + b.closes.length + b.fireCells.length == 0 && b.house == 0) return;

        b.active = true;
        b.mark = mark;
        b.buys = uint64(buys);
        b.sells = uint64(sells);
        uint64 cloid = (uint64(id) << 56) | ++m.seq;
        if (buys == sells) {
            emit BatchSent(id, cloid, true, 0, mark);
            _settle(id, mark, 0);
            return;
        }
        b.isBuy = buys > sells;
        b.sent = uint64(b.isBuy ? buys - sells : sells - buys);
        uint64 limit;
        if (b.isBuy) {
            uint64 cap = uint64(uint256(mark) * (10_000 + FORCED_SLIP_BPS) / 10_000);
            limit = forced ? (buyLimit < cap ? buyLimit : cap) : buyLimit;
        } else {
            uint64 floor_ = uint64(uint256(mark) * (10_000 - FORCED_SLIP_BPS) / 10_000);
            limit = forced ? (sellLimit > floor_ ? sellLimit : floor_) : sellLimit;
        }
        emit BatchSent(id, cloid, b.isBuy, b.sent, limit);
        core.placeOrder(m.asset, b.isBuy, b.sent, limit, cloid);
    }

    /// @notice Hyperliquid's fill of a batch (ElysiumCoreWriter's callback): `filledLots` of the order sent, at
    ///         `avgPx`. Anything from nothing to all of it.
    function onFill(uint64 cloid, uint64 filledLots, uint64 avgPx) external {
        if (msg.sender != address(core)) revert Unauthorized();
        uint8 id = uint8(cloid >> 56);
        Batch storage b = flying[id];
        if (!b.active || (cloid & ((1 << 56) - 1)) != markets[id].seq) revert BadState();
        if (filledLots > b.sent) filledLots = b.sent;
        _settle(id, filledLots > 0 ? avgPx : b.mark, filledLots);
    }

    /// @dev Settles a batch of which `filled` lots of the net order filled, at `px`. Every order on the side that
    ///      didn't need Hyperliquid fills whole (it crosses inside the pool). On the net side, room is what crossed
    ///      plus what filled; it goes to whole orders in turn (forced closes, then closes, then opens, then the
    ///      house). What doesn't fit is taken back: opens cancelled (their deposit and fee refunded), closes reopened,
    ///      fires tried again. Room left over is the house's (a stray, sold back next batch).
    function _settle(uint8 id, uint64 px, uint64 filled) internal {
        Market storage m = markets[id];
        Batch storage b = flying[id];
        // room per side: [buy, sell]
        uint64 roomBuy = b.sent == 0 || !b.isBuy ? b.buys : b.sells + filled;
        uint64 roomSell = b.sent == 0 || b.isBuy ? b.sells : b.buys + filled;

        for (uint256 i; i < b.fireCells.length; i++) {
            bytes32 key = b.fireCells[i];
            Fire storage f = fires[key][b.fireEpochs[i]];
            bool buy = !cells[key].long;
            if (!_take(buy, f.lots, roomBuy, roomSell)) {
                collecting[id].fireCells.push(key);
                collecting[id].fireEpochs.push(b.fireEpochs[i]);
                emit FireRetried(key, b.fireEpochs[i]);
                continue;
            }
            if (buy) roomBuy -= f.lots; else roomSell -= f.lots;
            f.settled = true;
            f.px = px;
            f.funding = buy ? m.fShort : m.fLong;
            m.openLots -= f.lots;
            m.netLots += buy ? int64(f.lots) : -int64(f.lots);
            Cell storage cell = cells[key];
            _removeFromBand(id, cell.long, _bandOfCell(m, cell), f.lots);
            emit FireSettled(key, b.fireEpochs[i], px);
        }
        for (uint256 i; i < b.closes.length; i++) {
            Position storage p = positions[b.closes[i]];
            bool buy = !p.long;
            if (!_take(buy, p.lots, roomBuy, roomSell)) {
                _reopen(b.closes[i], p);
                continue;
            }
            if (buy) roomBuy -= p.lots; else roomSell -= p.lots;
            p.state = CLOSED;
            p.exitPx = px;
            p.fundingClose = p.long ? m.fLong : m.fShort;
            m.openLots -= p.lots;
            m.netLots += buy ? int64(p.lots) : -int64(p.lots);
            _removeFromBand(id, p.long, p.band, p.lots);
            emit Closed(b.closes[i], px);
        }
        for (uint256 i; i < b.opens.length; i++) {
            uint256 commit = b.opens[i];
            Position storage p = positions[commit];
            bool buy = p.long;
            if (!_take(buy, p.lots, roomBuy, roomSell)) {
                _cancelOpen(commit, p);
                continue;
            }
            if (buy) roomBuy -= p.lots; else roomSell -= p.lots;
            p.state = OPEN;
            p.entryPx = px;
            p.fundingOpen = p.long ? m.fLong : m.fShort;
            m.pendingNet -= buy ? int64(p.lots) : -int64(p.lots);
            m.netLots += buy ? int64(p.lots) : -int64(p.lots);
            bytes32 key = _cellOf(id, p);
            Cell storage cell = cells[key];
            cell.lots += p.lots;
            p.cell = key;
            p.epoch = cell.epoch;
            // The position now counts in its cell's band (its stop shifted by funding), not its stop's.
            int64 cb = _bandOfCell(m, cell);
            if (cb != p.band) {
                _removeFromBand(id, p.long, p.band, p.lots);
                _addToBand(id, p.long, cb, p.lots);
                p.band = cb;
            }
            fund += int256(uint256(p.openFee));
            emit Opened(commit, key, p.epoch, px);
        }
        // The house's own order, then whatever room is left: both are the house's.
        if (b.house > 0) {
            uint64 h = uint64(b.house) < roomBuy ? uint64(b.house) : roomBuy;
            roomBuy -= h;
            m.strayLots += int64(h);
        } else if (b.house < 0) {
            uint64 h = uint64(-b.house) < roomSell ? uint64(-b.house) : roomSell;
            roomSell -= h;
            m.strayLots -= int64(h);
        }
        // Left-over room on the net side was filled on Hyperliquid for orders that couldn't take it.
        if (b.sent > 0) {
            if (b.isBuy && roomBuy > roomSell) m.strayLots += int64(roomBuy - roomSell);
            else if (!b.isBuy && roomSell > roomBuy) m.strayLots -= int64(roomSell - roomBuy);
        }
        emit BatchSettled(id, (uint64(id) << 56) | m.seq, px, filled, m.strayLots);
        delete flying[id];
    }

    /// @dev Whether an order of `lots` on `buy`'s side fits the room left.
    function _take(bool buy, uint64 lots, uint64 roomBuy, uint64 roomSell) internal pure returns (bool) {
        return buy ? lots <= roomBuy : lots <= roomSell;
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

    /// @notice The book cell of a position opening now: its stop shifted by its side's funding total, and its
    ///         take-profit, each moved onto a cell edge toward the entry (so they fire a little early, never late).
    function _cellOf(uint8 id, Position storage p) internal returns (bytes32 key) {
        Market storage m = markets[id];
        int256 w = int256(uint256(m.bucketWidth));
        int64 stopCell;
        int64 tpCell;
        if (p.long) {
            stopCell = int64(_ceilDiv(int256(uint256(p.stopPx)) - m.fLong, w));
            tpCell = p.tpPx == 0 ? TP_NONE_LONG : int64(int256(uint256(p.tpPx)) / w);
        } else {
            stopCell = int64(_floorDiv(int256(uint256(p.stopPx)) + m.fShort, w));
            tpCell = p.tpPx == 0 ? TP_NONE_SHORT : int64(_ceilDiv(int256(uint256(p.tpPx)), w));
        }
        key = keccak256(abi.encode(id, p.long, stopCell, tpCell));
        Cell storage c = cells[key];
        (c.market, c.long, c.stopCell, c.tpCell) = (id, p.long, stopCell, tpCell);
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

    function pokeFunding(uint8 id) external {
        _pokeFunding(id);
    }

    /// @notice What a market's next batch holds, and whether one is in flight: what a keeper needs to know to flush.
    ///         A house stray to sell back counts as an order.
    function pending(uint8 id) external view returns (uint256 opens, uint256 closes, uint256 fireCount, bool inFlight) {
        Batch storage c = collecting[id];
        uint256 fs = c.fireCells.length + (markets[id].strayLots != 0 ? 1 : 0);
        return (c.opens.length, c.closes.length, fs, flying[id].active);
    }

    /// @notice The pool at a glance: the backup fund, the float rule, and Hyperliquid's view of its account.
    function health() external view returns (int256 fund_, uint256 floatNeeded_, uint256 accountValue) {
        return (fund, floatNeeded(), core.accountValue());
    }

    // ------------------------------------------------------------------------------------------------------------
    // Claims
    // ------------------------------------------------------------------------------------------------------------

    /// @notice What a position's claim gets: (gain, loss) on its deposit, usd6, and the close fee in it.
    function outcomeOf(uint256 commit) public view returns (uint256 gain, uint256 loss, uint256 closeFee) {
        Position storage p = positions[commit];
        if (p.state == CANCELLED) return (p.openFee, 0, 0);
        uint64 exitPx;
        int128 fClose;
        if (p.state == CLOSED) {
            (exitPx, fClose) = (p.exitPx, p.fundingClose);
        } else if (p.state == OPEN && cells[p.cell].epoch > p.epoch) {
            Fire storage f = fires[p.cell][p.epoch];
            if (!f.settled) revert BadState();
            (exitPx, fClose) = (f.px, f.funding);
        } else {
            revert BadState();
        }
        Market storage m = markets[p.market];
        int256 K = int256(uint256(m.K));
        int256 lots = int256(uint256(p.lots));
        int256 move = int256(uint256(exitPx)) - int256(uint256(p.entryPx));
        int256 netK = (p.long ? lots * move : -lots * move) - lots * (int256(fClose) - int256(p.fundingOpen));
        closeFee = openFeeOf(p.market, p.lots, exitPx);
        int256 net = _floorDiv(netK, K) - int256(closeFee);
        if (net >= 0) gain = uint256(net);
        else loss = uint256(-net);
    }

    /// @notice A closed (or fired, or cancelled) position becomes a new margin note: deposit + gain - loss. What the
    ///         deposit can't cover (`deficit`) the backup fund pays.
    function claim(Proof calldata pr, uint256 commit, uint256 deficit, uint256 newCommit, bytes calldata memo) external {
        Position storage p = positions[commit];
        (uint256 gain, uint256 loss, uint256 closeFee) = outcomeOf(commit);
        uint256[11] memory pub = [
            commit, uint256(p.market), p.long ? 1 : 0, p.lots, p.limitPx, p.stopPx, p.tpPx, gain, loss, deficit, newCommit
        ];
        if (!claimVerifier.verifyProof(pr.a, pr.b, pr.c, pub)) revert BadProof();
        p.state = CLAIMED;
        fund += int256(closeFee) - int256(deficit);
        _insert(newCommit);
        emit Memo(newCommit, memo);
        emit Claimed(commit, newCommit, gain, loss, deficit);
    }

    // ------------------------------------------------------------------------------------------------------------

    function _ceilDiv(int256 a, int256 b) internal pure returns (int256) {
        int256 q = a / b;
        return (a % b != 0 && (a > 0) == (b > 0)) ? q + 1 : q;
    }

    function _floorDiv(int256 a, int256 b) internal pure returns (int256) {
        int256 q = a / b;
        return (a % b != 0 && (a < 0) != (b < 0)) ? q - 1 : q;
    }
}
