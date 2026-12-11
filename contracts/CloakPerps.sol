// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PoseidonT5} from "poseidon-solidity/PoseidonT5.sol";
import {PerpsState} from "./PerpsState.sol";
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
/// @notice Private perps on Hyperliquid's book (docs/SPEC.md, docs/PROTOCOL.md, docs/SECURITY.md).
///
///         Money lives as private margin notes in a Merkle tree. Opening a position spends one into a position note:
///         its order is public (the books need it), its deposit and owner are not. Orders queue per market and go to
///         Hyperliquid as one net order per batch; the fill sets every order's entry. Each open position sits in a
///         cell of the public book, keyed by its stop (shifted by funding) and its take-profit: when the mark reaches
///         either, anyone may fire the cell and its whole size closes in the next batch. A closed position is claimed
///         into a new margin note; what its deposit can't cover is recorded against the backup fund.
///
///         Three guards keep one trader's loss from reaching another's money:
///         - every position's stop and safety deposit, proven at open (circuits/lib/rules.circom);
///         - the backup fund rule: stops are counted in price bands as wide as the market's worst 5-second move, and an
///           open is refused if a gap through two neighbouring bands could cost more than the fund holds;
///         - the float rule: an open is refused if the pool's Hyperliquid account couldn't margin the net position.
///
///         The pool is two contracts sharing this storage (PerpsState): this one, and PerpsBatches (fires, batches,
///         fills), which this one runs by delegatecall. Every function is declared here, so the pool has one ABI.
contract CloakPerps is PerpsState, IHyperCoreReceiver {
    struct Proof {
        uint256[2] a;
        uint256[2][2] b;
        uint256[2] c;
    }

    IERC20 public immutable usdc;
    IOpenVerifier public immutable openVerifier;
    IOwnVerifier public immutable ownVerifier;
    IClaimVerifier public immutable claimVerifier;
    ISpendVerifier public immutable spendVerifier;
    /// @notice The batch half of the pool (PerpsBatches), run by delegatecall.
    address public immutable batches;

    constructor(IERC20 usdc_, IHyperCore core_, IOpenVerifier o, IOwnVerifier w, IClaimVerifier c, ISpendVerifier s, address batches_)
        PerpsState(core_)
    {
        usdc = usdc_;
        openVerifier = o;
        ownVerifier = w;
        claimVerifier = c;
        spendVerifier = s;
        batches = batches_;
        owner = msg.sender;
    }

    // ------------------------------------------------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------------------------------------------------

    /// @notice Lists a market, or changes a listed one's limits. What fixes where open positions' stops sit (the asset,
    ///         lots per coin, cell and band widths) can never change once listed, and the fee can only go down.
    function listMarket(uint8 id, Market calldata m) external {
        if (msg.sender != owner) revert Unauthorized();
        // 10x at most at launch, whatever the market.
        if (m.maxLev < 1 || m.maxLev > 10 || m.K == 0 || m.bucketWidth == 0 || m.bandWidth < m.bucketWidth || m.maxLossBps > 8000 || m.gapBps >= 10_000) revert BadParams();
        Market storage s = markets[id];
        bool relist = s.listed;
        if (relist && (m.asset != s.asset || m.K != s.K || m.bucketWidth != s.bucketWidth || m.bandWidth != s.bandWidth || m.feeBps > s.feeBps)) {
            revert BadParams();
        }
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

    /// @notice Stops new opens in a market. Closes, fires and claims never stop.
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

    /// @notice The smallest deposit, usd6 ($1): the margin tree holds about a million notes, and filling it with dust
    ///         would stop every claim and withdrawal.
    uint256 public constant MIN_DEPOSIT = 1e6;

    /// @notice USDC in, as a margin note for `ownerPk`. The deposit (amount, depositor) is public, as any deposit is.
    function deposit(uint256 amount, uint256 ownerPk, uint256 salt, bytes calldata memo) external returns (uint256 leaf) {
        if (amount < MIN_DEPOSIT || amount >= 2 ** 48 || ownerPk >= FIELD || salt >= FIELD) revert BadParams();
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
        int256 netBefore = _netOf(m);
        m.pendingNet += o.long ? int64(o.lots) : -int64(o.lots);
        pos.band = int64(uint64(o.stopPx / m.bandWidth));
        _addToBand(o.market, o.long, pos.band, o.lots);
        _checkFund(o.market, o.long, pos.band);
        // The float rule binds only an open that adds to what Hyperliquid must margin. One on the other side of the net
        // lowers it, so it always goes through, even while the float is short.
        if (_abs(_netOf(m)) > _abs(netBefore)) _checkFloat();
        queues[o.market].opens.push(o.positionCommit);
        emit OpenRequested(o.positionCommit, o.market, o.long, o.lots, o.limitPx, o.stopPx, o.tpPx);
    }

    /// @notice The `action` an ownership proof binds for the position's next close request at `exitLimit`. It names
    ///         the request's number, so a proof once used (it's public on chain) can't be sent again later by anyone.
    function closeAction(uint256 commit, uint64 exitLimit) public view returns (uint256) {
        return uint256(keccak256(abi.encode("close", block.chainid, address(this), commit, exitLimit, positions[commit].closeNonce))) % FIELD;
    }

    /// @notice Close an open position at `exitLimit` or better, in a coming batch. Only its owner can (an ownership
    ///         proof, good for this one request).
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
        pos.closeNonce++;
        cell.lots -= pos.lots;
        pos.state = PENDING_CLOSE;
        pos.exitLimit = exitLimit;
        queues[pos.market].closes.push(commit);
        emit CloseRequested(commit, exitLimit);
    }

    // ------------------------------------------------------------------------------------------------------------
    // The book and batches: PerpsBatches, by delegatecall
    // ------------------------------------------------------------------------------------------------------------

    /// @notice Fires a cell whose stop (`byStop`) or take-profit the mark has reached: every position in it closes at
    ///         exactly the cell's price, and the house sells them on Hyperliquid. Anyone may call it.
    function fire(bytes32, bool) external {
        _delegate();
    }

    /// @notice Sends up to MAX_BATCH of a market's waiting orders as one net order. Anyone.
    function flush(uint8) external {
        _delegate();
    }

    /// @notice Sends the house's position to Hyperliquid if no order of its is out (or the one out went unanswered
    ///         for BATCH_TIMEOUT). Anyone.
    function unwindHouse(uint8) external {
        _delegate();
    }

    /// @notice Hyperliquid's fill of a batch, from the core only.
    function onFill(uint64, uint64, uint64) external {
        _delegate();
    }

    /// @notice Settles a batch Hyperliquid hasn't answered within BATCH_TIMEOUT as filled 0. Anyone.
    function expireBatch(uint8) external {
        _delegate();
    }

    /// @notice Checks the pool's Hyperliquid position for a market against its books; a difference makes the market
    ///         close-only. Anyone.
    function reconcile(uint8) external {
        _delegate();
    }

    function _delegate() internal {
        address impl = batches;
        assembly ("memory-safe") {
            let ptr := mload(0x40)
            calldatacopy(ptr, 0, calldatasize())
            let ok := delegatecall(gas(), impl, ptr, calldatasize(), 0, 0)
            returndatacopy(ptr, 0, returndatasize())
            switch ok
            case 0 { revert(ptr, returndatasize()) }
            default { return(ptr, returndatasize()) }
        }
    }

    // ------------------------------------------------------------------------------------------------------------
    // The guards: the backup fund rule and the float rule
    // ------------------------------------------------------------------------------------------------------------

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
            uint256 abs = _abs(_netOf(m));
            if (abs == 0) continue;
            need += abs * core.markPx(m.asset) / m.K * floatBps / 10_000;
        }
    }

    /// @dev The market's net position on Hyperliquid once everything waiting fills: the book, orders waiting, the house's.
    function _netOf(Market storage m) internal view returns (int256) {
        return int256(m.netLots) + m.pendingNet + m.strayLots;
    }

    function _abs(int256 x) internal pure returns (uint256) {
        return uint256(x < 0 ? -x : x);
    }

    function _checkFloat() internal view {
        if (floatNeeded() > core.accountValue()) revert FloatShort();
    }

    function pokeFunding(uint8 id) external {
        _pokeFunding(id);
    }

    /// @notice What a market's queue holds, whether a batch is in flight, and the house's position waiting for an
    ///         order (none out): what a keeper needs to know to flush or unwind.
    function pending(uint8 id) external view returns (uint256 opens, uint256 closes, uint256 houseWaiting, bool inFlight) {
        Queue storage q = queues[id];
        int64 h = markets[id].strayLots;
        uint256 house = houseOrders[id].active ? 0 : uint256(int256(h < 0 ? -h : h));
        return (q.opens.length - q.openHead, q.closes.length - q.closeHead, house, flying[id].active);
    }

    /// @notice When the batch in flight was sent (0 if none): a keeper expires it after BATCH_TIMEOUT.
    function inFlightSince(uint8 id) external view returns (uint64) {
        return flying[id].active ? flying[id].sentAt : 0;
    }

    /// @notice The pool at a glance: the backup fund, the float rule, and Hyperliquid's view of its account.
    function health() external view returns (int256 fund_, uint256 floatNeeded_, uint256 accountValue) {
        return (fund, floatNeeded(), core.accountValue());
    }

    // ------------------------------------------------------------------------------------------------------------
    // Claims
    // ------------------------------------------------------------------------------------------------------------

    /// @notice What a position's claim gets: (gain, loss) on its deposit, usd6, and the close fee in it. A fired
    ///         position's exit is what its cell fired at: its take-profit, or its stop (shifted by funding), or the
    ///         mark if the market had already jumped past the stop.
    function outcomeOf(uint256 commit) public view returns (uint256 gain, uint256 loss, uint256 closeFee) {
        Position storage p = positions[commit];
        if (p.state == CANCELLED) return (p.openFee, 0, 0);
        uint64 exitPx;
        int128 fClose;
        if (p.state == CLOSED) {
            (exitPx, fClose) = (p.exitPx, p.fundingClose);
        } else if (p.state == OPEN && cells[p.cell].epoch > p.epoch) {
            Fire storage f = fires[p.cell][p.epoch];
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

    /// @notice A closed (or fired, or cancelled) position becomes a new margin note: deposit + gain - loss, never less
    ///         than zero. Its owner only (the proof). A jump past a stop is paid from the rest of the deposit (the open
    ///         rule leaves at least the market's gap allowance G there). Only a jump past the whole deposit leaves a
    ///         `deficit` (worked out by the proof from the private deposit): it pays nobody, and the backup fund takes
    ///         it, never another trader.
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
}
