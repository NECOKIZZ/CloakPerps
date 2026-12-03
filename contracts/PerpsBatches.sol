// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PerpsState} from "./PerpsState.sol";
import {IHyperCore} from "./core/IHyperCore.sol";

/// @notice The pool's book, batches and house: firing stops, sending each market's voluntary orders to Hyperliquid as
///         one net order, settling the fill, and the house selling back what it took over. CloakPerps runs these by
///         delegatecall on its own storage (this contract holds none that matters, and refuses direct calls).
///
///         The rule behind all of it: **a trader only ever gets a price they chose.** A voluntary order fills at its
///         limit or better, or is taken back. A stop or take-profit closes at exactly its price, the moment it fires:
///         the house takes the position over at that price and sells it on Hyperliquid on its own lane, and whatever
///         the market does in between (a gap, a thin book, a late keeper) is the house's, booked to the backup fund.
///         The same house takes whatever Hyperliquid filled that no order took (a partial or late fill). So the pool's
///         Hyperliquid account always equals the book plus the house, and no trader's position or loss ever reaches
///         another's money: the fund rule sizes the fund for the house's worst case.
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

    // ------------------------------------------------------------------------------------------------------------
    // Stops and take-profits
    // ------------------------------------------------------------------------------------------------------------

    /// @notice Fires a cell whose stop (`byStop`) or take-profit the mark has reached. Every position in it closes now,
    ///         The house takes them over and sells them on Hyperliquid at once. A take-profit closes at its own price.
    ///         A stop is a trigger, as on every exchange: it closes at its price, or at the mark if the market has
    ///         already jumped past it, and the trader's deposit pays that jump. Only a loss beyond the whole deposit
    ///         is the backup fund's (`claim`'s deficit). Anyone may call it, and no one can fire before the price is
    ///         reached.
    function fire(bytes32 key, bool byStop) external viaPool {
        Cell storage c = cells[key];
        if (c.lots == 0) revert BadState();
        uint8 id = c.market;
        _pokeFunding(id);
        Market storage m = markets[id];
        int256 mark = int256(uint256(core.markPx(m.asset)));
        int256 w = int256(uint256(m.bucketWidth));
        int256 px;
        bool reached;
        if (byStop) {
            px = c.long ? int256(c.stopCell) * w + m.fLong : int256(c.stopCell) * w - m.fShort;
            reached = c.long ? mark <= px : mark >= px;
        } else {
            px = int256(c.tpCell) * w;
            reached = c.long ? (c.tpCell != TP_NONE_LONG && mark >= px) : (c.tpCell != TP_NONE_SHORT && mark <= px);
        }
        if (!reached) revert NotReached();
        // a stop the market jumped past closes where the market is: the jump is the trader's, from their deposit
        if (byStop && (c.long ? mark < px : mark > px)) px = mark;
        if (px < 1) px = 1;
        uint64 lots = c.lots;
        uint32 epoch = c.epoch;
        Fire storage f = fires[key][epoch];
        (f.settled, f.lots, f.px, f.funding) = (true, lots, uint64(uint256(px)), c.long ? m.fLong : m.fShort);
        m.openLots -= lots;
        m.netLots += c.long ? -int64(lots) : int64(lots);
        _removeFromBand(id, c.long, _bandOfCell(m, c), lots);
        c.epoch++;
        c.lots = 0;
        emit CellFired(key, epoch, byStop, lots);
        emit FireSettled(key, epoch, uint64(uint256(px)));
        _houseTake(id, c.long ? int256(uint256(lots)) : -int256(uint256(lots)), uint256(px));
        _houseUnwind(id);
    }

    // ------------------------------------------------------------------------------------------------------------
    // Voluntary orders, in batches
    // ------------------------------------------------------------------------------------------------------------

    /// @notice Sends up to MAX_BATCH of a market's waiting orders as one net order. Anyone may call it. One batch
    ///         flies at a time. An order the mark has already passed is taken back now.
    function flush(uint8 id) external viaPool {
        Batch storage b = flying[id];
        if (b.active) revert InFlight();
        Market storage m = markets[id];
        if (!m.listed) revert BadState();
        _pokeFunding(id);
        uint64 mark = core.markPx(m.asset);
        Queue storage q = queues[id];
        uint256 room = MAX_BATCH;
        uint256 buys;
        uint256 sells;
        uint64 buyLimit = type(uint64).max;
        uint64 sellLimit = 0;
        for (uint256 n = q.closes.length; q.closeHead < n && room > 0; room--) {
            uint256 commit = q.closes[q.closeHead++];
            Position storage p = positions[commit];
            if (p.long ? mark < p.exitLimit : mark > p.exitLimit) {
                _reopen(commit, p);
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
            b.opens.push(commit);
            if (p.long) { buys += p.lots; if (p.limitPx < buyLimit) buyLimit = p.limitPx; }
            else { sells += p.lots; if (p.limitPx > sellLimit) sellLimit = p.limitPx; }
        }
        if (b.opens.length + b.closes.length == 0) return;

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
        uint64 limit = b.isBuy ? buyLimit : sellLimit;
        emit BatchSent(id, cloid, b.isBuy, b.sent, limit);
        core.placeOrder(m.asset, b.isBuy, b.sent, limit, cloid);
    }

    /// @notice Hyperliquid's fill of an order (ElysiumCoreWriter's callback): `filledLots` of it, at `avgPx`. A batch's
    ///         settles the batch; the house's, or one for a batch given up on, is the house's.
    function onFill(uint64 cloid, uint64 filledLots, uint64 avgPx) external viaPool {
        if (msg.sender != address(core)) revert Unauthorized();
        if (cloid & HOUSE_BIT != 0) _houseFill(cloid, filledLots, avgPx);
        else _batchFill(cloid, filledLots, avgPx);
    }

    function _houseFill(uint64 cloid, uint64 filledLots, uint64 avgPx) internal {
        uint8 id = uint8(cloid >> 56);
        int64 out = expired[cloid]; // the house order's lots as sent (above zero a buy), answered once
        if (out == 0) revert BadState();
        delete expired[cloid];
        unanswered[id] -= uint64(out > 0 ? out : -out);
        HouseOrder storage o = houseOrders[id];
        bool current = o.active && o.cloid == cloid;
        if (current) o.active = false;
        uint64 most = uint64(out > 0 ? out : -out);
        if (filledLots > most) filledLots = most;
        if (filledLots > 0) _houseTake(id, out > 0 ? int256(uint256(filledLots)) : -int256(uint256(filledLots)), avgPx);
        // Keep selling back while each answer makes progress (an empty one waits for unwindHouse).
        if (current && filledLots > 0) _houseUnwind(id);
    }

    function _batchFill(uint64 cloid, uint64 filledLots, uint64 avgPx) internal {
        uint8 id = uint8(cloid >> 56);
        Batch storage b = flying[id];
        if (b.active && (cloid & (HOUSE_BIT - 1)) == markets[id].seq) {
            if (filledLots > b.sent) filledLots = b.sent;
            _settle(id, filledLots > 0 ? avgPx : b.mark, filledLots);
            return;
        }
        // A batch given up on: what did fill is the house's.
        int64 sent = expired[cloid];
        if (sent == 0) revert BadState();
        delete expired[cloid];
        unanswered[id] -= uint64(sent > 0 ? sent : -sent);
        uint64 most = uint64(sent > 0 ? sent : -sent);
        if (filledLots > most) filledLots = most;
        emit LateFill(id, cloid, filledLots, avgPx);
        if (filledLots > 0) {
            _houseTake(id, sent > 0 ? int256(uint256(filledLots)) : -int256(uint256(filledLots)), avgPx);
            _houseUnwind(id);
        }
    }

    /// @notice A batch Hyperliquid hasn't answered within BATCH_TIMEOUT is taken back (filled 0: closes reopened, opens
    ///         cancelled and refunded), so the market moves on. Anyone may call it. A fill that comes later is the
    ///         house's.
    function expireBatch(uint8 id) external viaPool {
        Batch storage b = flying[id];
        if (!b.active || block.timestamp < uint256(b.sentAt) + BATCH_TIMEOUT) revert BadState();
        uint64 cloid = (uint64(id) << 56) | markets[id].seq;
        expired[cloid] = b.isBuy ? int64(b.sent) : -int64(b.sent);
        unanswered[id] += b.sent;
        emit BatchExpired(id, cloid);
        core.cancelOrder(cloid);
        _settle(id, b.mark, 0);
    }

    /// @notice Checks the pool's Hyperliquid account against its books for a market: the book's positions plus the
    ///         house's must equal what the account holds, give or take orders still unanswered and a lot of rounding.
    ///         A difference means someone misreported a fill or traded the account: the market goes close-only, so no
    ///         one opens against books that are wrong. Anyone may call it, when no batch of the market is out.
    function reconcile(uint8 id) external viaPool {
        Market storage m = markets[id];
        if (!m.listed) revert BadState();
        if (flying[id].active) revert InFlight();
        int256 books = int256(m.netLots) + m.strayLots;
        int256 held = core.positionOf(m.asset);
        int256 diff = held > books ? held - books : books - held;
        bool ok = diff <= int256(uint256(unanswered[id])) + 1;
        emit Reconciled(id, held, books, unanswered[id], ok);
        if (!ok) m.closeOnly = true;
    }

    /// @notice Sends the house's position back to Hyperliquid if no order of its is out, or if the one out hasn't been
    ///         answered within BATCH_TIMEOUT (its fill, if it comes, still counts). Anyone may call it.
    function unwindHouse(uint8 id) external viaPool {
        HouseOrder storage o = houseOrders[id];
        if (o.active && block.timestamp >= uint256(o.sentAt) + BATCH_TIMEOUT) o.active = false;
        _houseUnwind(id);
    }

    /// @dev Settles a batch of which `filled` lots of the net order filled, at `px`. The side that didn't need
    ///      Hyperliquid crosses inside the pool; the net side has what crossed plus what filled. Room goes to whole
    ///      orders in turn, closes first. An order that doesn't fit, or whose own limit `px` breaks, is taken back.
    ///      Whatever Hyperliquid did that the orders didn't take is the house's.
    function _settle(uint8 id, uint64 px, uint64 filled) internal {
        Batch storage b = flying[id];
        Room memory r;
        r.buy = b.sent == 0 || !b.isBuy ? b.buys : b.sells + filled;
        r.sell = b.sent == 0 || b.isBuy ? b.sells : b.buys + filled;
        _settleCloses(id, px, r);
        _settleOpens(id, px, r);
        int256 hl = b.sent == 0 ? int256(0) : (b.isBuy ? int256(uint256(filled)) : -int256(uint256(filled)));
        emit BatchSettled(id, (uint64(id) << 56) | markets[id].seq, px, filled, int64(hl - r.book));
        delete flying[id];
        if (hl != r.book) {
            _houseTake(id, hl - r.book, px);
            _houseUnwind(id);
        }
    }

    /// @dev What's left to fill on each side, and what the orders took (bought less sold, in lots).
    struct Room {
        uint64 buy;
        uint64 sell;
        int256 book;
    }

    /// @dev Whether an order of `lots` on `buy`'s side fits, and takes it if so.
    function _fits(Room memory r, bool buy, uint64 lots) internal pure returns (bool) {
        if (buy ? lots > r.buy : lots > r.sell) return false;
        if (buy) r.buy -= lots; else r.sell -= lots;
        r.book += buy ? int256(uint256(lots)) : -int256(uint256(lots));
        return true;
    }

    function _settleCloses(uint8 id, uint64 px, Room memory r) internal {
        Market storage m = markets[id];
        uint256[] storage closes = flying[id].closes;
        for (uint256 i; i < closes.length; i++) {
            Position storage p = positions[closes[i]];
            // A long's close sells at its limit or above; a short's buys at its limit or below.
            if ((p.long ? px < p.exitLimit : px > p.exitLimit) || !_fits(r, !p.long, p.lots)) {
                _reopen(closes[i], p);
                continue;
            }
            p.state = CLOSED;
            p.exitPx = px;
            p.fundingClose = p.long ? m.fLong : m.fShort;
            m.openLots -= p.lots;
            m.netLots += p.long ? -int64(p.lots) : int64(p.lots);
            _removeFromBand(id, p.long, p.band, p.lots);
            emit Closed(closes[i], px);
        }
    }

    function _settleOpens(uint8 id, uint64 px, Room memory r) internal {
        Market storage m = markets[id];
        uint256[] storage opens = flying[id].opens;
        for (uint256 i; i < opens.length; i++) {
            uint256 commit = opens[i];
            Position storage p = positions[commit];
            // A long opens at its limit or below, a short at its limit or above: where its rules were proven.
            if ((p.long ? px > p.limitPx : px < p.limitPx) || !_fits(r, p.long, p.lots)) {
                _cancelOpen(commit, p);
                continue;
            }
            p.state = OPEN;
            p.entryPx = px;
            p.fundingOpen = p.long ? m.fLong : m.fShort;
            m.pendingNet -= p.long ? int64(p.lots) : -int64(p.lots);
            m.netLots += p.long ? int64(p.lots) : -int64(p.lots);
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
    }

    // ------------------------------------------------------------------------------------------------------------
    // The house
    // ------------------------------------------------------------------------------------------------------------

    /// @dev The house's position changes by `q` lots (signed) at `px`. Adding to it adds to its cost; reducing it books
    ///      the difference from what those lots cost to the fund; going past zero starts the other side at `px`.
    function _houseTake(uint8 id, int256 q, uint256 px) internal {
        if (q == 0) return;
        Market storage m = markets[id];
        int256 h = m.strayLots;
        int256 cost = houseCost[id];
        int256 p = int256(px);
        int256 pnl;
        if (h == 0 || (h > 0) == (q > 0)) {
            cost += q * p;
            h += q;
        } else {
            int256 r = (q > 0 ? q : -q) <= (h > 0 ? h : -h) ? q : -h; // the part that reduces
            // pnl, in usd6 x K: r x (average cost - px). Rounded down: the fund never books a cent it didn't make.
            pnl = r * cost / h - r * p;
            cost = cost * (h + r) / h;
            h += r;
            if (q != r) {
                cost = (q - r) * p;
                h = q - r;
            }
            fund += _floorDiv(pnl, int256(uint256(m.K)));
        }
        m.strayLots = int64(h);
        houseCost[id] = cost;
        emit HouseTook(id, q, px, pnl);
    }

    /// @dev Sends the house's whole position to Hyperliquid (immediate-or-cancel, HOUSE_SLIP_BPS from the mark), unless
    ///      an order of its is already out or there's no fresh mark (then unwindHouse, by anyone, sends it later).
    function _houseUnwind(uint8 id) internal {
        Market storage m = markets[id];
        HouseOrder storage o = houseOrders[id];
        int64 h = m.strayLots;
        if (o.active || h == 0) return;
        uint64 mark;
        try core.markPx(m.asset) returns (uint64 v) { mark = v; } catch { return; }
        bool isBuy = h < 0;
        uint64 lots = uint64(isBuy ? -h : h);
        uint64 limit = uint64(uint256(mark) * (isBuy ? 10_000 + HOUSE_SLIP_BPS : 10_000 - HOUSE_SLIP_BPS) / 10_000);
        uint64 cloid = (uint64(id) << 56) | HOUSE_BIT | ++houseSeq[id];
        (o.active, o.cloid, o.sentAt) = (true, cloid, uint64(block.timestamp));
        expired[cloid] = isBuy ? int64(lots) : -int64(lots);
        unanswered[id] += lots;
        emit HouseOrderSent(id, cloid, isBuy, lots, limit);
        core.placeOrder(m.asset, isBuy, lots, limit, cloid);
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
