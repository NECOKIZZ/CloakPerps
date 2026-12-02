// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PerpsState} from "./PerpsState.sol";
import {IHyperCore} from "./core/IHyperCore.sol";

/// @notice The pool's book and batches: firing cells, sending each market's waiting orders to Hyperliquid as one net
///         order, and settling the fill. CloakPerps runs these by delegatecall on its own storage (this contract holds
///         none that matters, and refuses direct calls).
///
///         What keeps one trader's loss from reaching another's money here:
///         - fired cells go first in every batch, and a batch takes at most MAX_BATCH items, so no flood of orders can
///           make a flush too big for a block or push stops behind it;
///         - in a batch carrying fired cells, the order goes at the forced limit (mark +- min(5%, G)), and voluntary
///           orders whose own limits are tighter wait for the next batch, so nobody's limit can stop a stop filling;
///         - every voluntary order is checked against its own limit at the fill price: one that the price breaks is
///           taken back (an open cancelled, a close reopened), so an entry is never worse than the limit its safety
///           rules were proven at;
///         - whatever Hyperliquid filled that no order took (partial fills, taken-back orders, late fills of expired
///           batches) is the house's stray, sold back next batch: the pool's account always equals the book plus the
///           stray, and no trader is ever given a fill they didn't ask for;
///         - a batch Hyperliquid hasn't answered in BATCH_TIMEOUT can be expired by anyone, so a lost answer can't
///           freeze a market.
contract PerpsBatches is PerpsState {
    address private immutable self;

    constructor(IHyperCore core_) PerpsState(core_) {
        self = address(this);
    }

    /// @dev Only as the pool's code (delegatecall), never on this contract's own storage.
    modifier viaPool() {
        if (address(this) == self) revert Unauthorized();
        _;
    }

    /// @notice Fire a cell whose stop (`byStop`) or take-profit the mark has reached: its whole size closes in the next
    ///         batch. Anyone may call it; it can't fire a cell the mark hasn't reached.
    function fire(bytes32 key, bool byStop) external viaPool {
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
        Queue storage q = queues[c.market];
        q.fireCells.push(key);
        q.fireEpochs.push(c.epoch);
        fires[key][c.epoch].lots = c.lots;
        emit CellFired(key, c.epoch, byStop, c.lots);
        c.epoch++;
        c.lots = 0;
    }

    /// @notice Sends up to MAX_BATCH of a market's waiting items (fired cells first) as one net order. Anyone may call
    ///         it. One batch flies at a time.
    function flush(uint8 id) external viaPool {
        Batch storage b = flying[id];
        if (b.active) revert InFlight();
        Market storage m = markets[id];
        if (!m.listed) revert BadState();
        _pokeFunding(id);
        uint64 mark = core.markPx(m.asset);
        Queue storage q = queues[id];
        uint256 slip = m.gapBps < FORCED_SLIP_BPS ? m.gapBps : FORCED_SLIP_BPS;
        uint64 cap = uint64(uint256(mark) * (10_000 + slip) / 10_000);
        uint64 floor_ = uint64(uint256(mark) * (10_000 - slip) / 10_000);
        uint256 room = MAX_BATCH;
        uint256 buys;
        uint256 sells;

        // Fired cells first.
        for (uint256 n = q.fireCells.length; q.fireHead < n && room > 0; room--) {
            uint64 i = q.fireHead++;
            bytes32 key = q.fireCells[i];
            b.fireCells.push(key);
            b.fireEpochs.push(q.fireEpochs[i]);
            uint64 lots = fires[key][q.fireEpochs[i]].lots;
            if (cells[key].long) sells += lots; else buys += lots;
        }
        // The house sells back its stray.
        int64 house = -m.strayLots;
        if (house > 0) buys += uint64(house); else if (house < 0) sells += uint64(-house);
        bool forced = b.fireCells.length > 0 || house != 0;

        // Voluntary orders. One the mark has already passed is taken back now. In a forced batch, one whose limit is
        // tighter than the forced limit waits for the next batch (at the back of the queue).
        uint64 buyLimit = type(uint64).max;
        uint64 sellLimit = 0;
        for (uint256 n = q.closes.length; q.closeHead < n && room > 0; room--) {
            uint256 commit = q.closes[q.closeHead++];
            Position storage p = positions[commit];
            if (p.long ? mark < p.exitLimit : mark > p.exitLimit) {
                _reopen(commit, p);
                continue;
            }
            if (forced && (p.long ? p.exitLimit > floor_ : p.exitLimit < cap)) {
                q.closes.push(commit);
                continue;
            }
            b.closes.push(commit);
            if (p.long) { sells += p.lots; if (p.exitLimit > sellLimit) sellLimit = p.exitLimit; }
            else { buys += p.lots; if (p.exitLimit < buyLimit) buyLimit = p.exitLimit; }
        }
        for (uint256 n = q.opens.length; q.openHead < n && room > 0; room--) {
            uint256 commit = q.opens[q.openHead++];
            Position storage p = positions[commit];
            if (p.long ? mark > p.limitPx : mark < p.limitPx) {
                _cancelOpen(commit, p);
                continue;
            }
            if (forced && (p.long ? p.limitPx < cap : p.limitPx > floor_)) {
                q.opens.push(commit);
                continue;
            }
            b.opens.push(commit);
            if (p.long) { buys += p.lots; if (p.limitPx < buyLimit) buyLimit = p.limitPx; }
            else { sells += p.lots; if (p.limitPx > sellLimit) sellLimit = p.limitPx; }
        }
        if (b.opens.length + b.closes.length + b.fireCells.length == 0 && house == 0) return;

        b.active = true;
        b.mark = mark;
        b.buys = uint64(buys);
        b.sells = uint64(sells);
        b.sentAt = uint64(block.timestamp);
        uint64 cloid = (uint64(id) << 56) | ++m.seq;
        if (buys == sells) {
            emit BatchSent(id, cloid, true, 0, mark);
            _settle(id, mark, 0);
            return;
        }
        b.isBuy = buys > sells;
        b.sent = uint64(b.isBuy ? buys - sells : sells - buys);
        uint64 limit = b.isBuy ? (forced ? cap : buyLimit) : (forced ? floor_ : sellLimit);
        emit BatchSent(id, cloid, b.isBuy, b.sent, limit);
        core.placeOrder(m.asset, b.isBuy, b.sent, limit, cloid);
    }

    /// @notice Hyperliquid's fill of a batch (ElysiumCoreWriter's callback): `filledLots` of the order sent, at
    ///         `avgPx`. Anything from nothing to all of it. A fill for a batch that was expired is the house's.
    function onFill(uint64 cloid, uint64 filledLots, uint64 avgPx) external viaPool {
        if (msg.sender != address(core)) revert Unauthorized();
        uint8 id = uint8(cloid >> 56);
        Batch storage b = flying[id];
        if (b.active && (cloid & ((1 << 56) - 1)) == markets[id].seq) {
            if (filledLots > b.sent) filledLots = b.sent;
            _settle(id, filledLots > 0 ? avgPx : b.mark, filledLots);
            return;
        }
        int64 sent = expired[cloid];
        if (sent == 0) revert BadState();
        delete expired[cloid];
        uint64 most = uint64(sent > 0 ? sent : -sent);
        if (filledLots > most) filledLots = most;
        markets[id].strayLots += sent > 0 ? int64(filledLots) : -int64(filledLots);
        emit LateFill(id, cloid, filledLots, avgPx);
    }

    /// @notice A batch Hyperliquid hasn't answered within BATCH_TIMEOUT settles as filled 0 (its fired cells tried
    ///         again, its closes reopened, its opens cancelled), so the market moves on. Anyone may call it.
    function expireBatch(uint8 id) external viaPool {
        Batch storage b = flying[id];
        if (!b.active || block.timestamp < uint256(b.sentAt) + BATCH_TIMEOUT) revert BadState();
        uint64 cloid = (uint64(id) << 56) | markets[id].seq;
        expired[cloid] = b.isBuy ? int64(b.sent) : -int64(b.sent);
        emit BatchExpired(id, cloid);
        core.cancelOrder(cloid);
        _settle(id, b.mark, 0);
    }

    /// @dev Settles a batch of which `filled` lots of the net order filled, at `px`. The side that didn't need
    ///      Hyperliquid crosses inside the pool; the net side has what crossed plus what filled. Room goes to whole
    ///      items in turn: fired cells, then closes, then opens. An item that doesn't fit, or whose own limit `px`
    ///      breaks, is taken back: a fire tried again, a close reopened, an open cancelled (deposit and fee refunded).
    ///      Whatever Hyperliquid did that the book's items didn't take is the house's stray.
    function _settle(uint8 id, uint64 px, uint64 filled) internal {
        Market storage m = markets[id];
        Batch storage b = flying[id];
        uint64 roomBuy = b.sent == 0 || !b.isBuy ? b.buys : b.sells + filled;
        uint64 roomSell = b.sent == 0 || b.isBuy ? b.sells : b.buys + filled;
        int256 book; // lots the book's items bought, less those they sold

        for (uint256 i; i < b.fireCells.length; i++) {
            bytes32 key = b.fireCells[i];
            Fire storage f = fires[key][b.fireEpochs[i]];
            bool buy = !cells[key].long;
            if (buy ? f.lots > roomBuy : f.lots > roomSell) {
                queues[id].fireCells.push(key);
                queues[id].fireEpochs.push(b.fireEpochs[i]);
                emit FireRetried(key, b.fireEpochs[i]);
                continue;
            }
            if (buy) roomBuy -= f.lots; else roomSell -= f.lots;
            book += buy ? int256(uint256(f.lots)) : -int256(uint256(f.lots));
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
            // A long's close sells at the limit or above; a short's buys at the limit or below.
            if ((buy ? p.lots > roomBuy : p.lots > roomSell) || (p.long ? px < p.exitLimit : px > p.exitLimit)) {
                _reopen(b.closes[i], p);
                continue;
            }
            if (buy) roomBuy -= p.lots; else roomSell -= p.lots;
            book += buy ? int256(uint256(p.lots)) : -int256(uint256(p.lots));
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
            // A long opens at its limit or below; a short at its limit or above (its safety rules were proven there).
            if ((buy ? p.lots > roomBuy : p.lots > roomSell) || (p.long ? px > p.limitPx : px < p.limitPx)) {
                _cancelOpen(commit, p);
                continue;
            }
            if (buy) roomBuy -= p.lots; else roomSell -= p.lots;
            book += buy ? int256(uint256(p.lots)) : -int256(uint256(p.lots));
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
        // The pool's account moved by what Hyperliquid filled; the book by what its items took. The difference is the
        // house's: account = book + stray, always.
        int256 hl = b.sent == 0 ? int256(0) : (b.isBuy ? int256(uint256(filled)) : -int256(uint256(filled)));
        m.strayLots += int64(hl - book);
        emit BatchSettled(id, (uint64(id) << 56) | m.seq, px, filled, m.strayLots);
        delete flying[id];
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
}
