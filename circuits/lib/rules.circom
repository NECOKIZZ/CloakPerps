pragma circom 2.1.6;

// The open rules of docs/SPEC.md, section 5, in integers (src/model/rules.ts is the same in floating point).
//
// Units: USD amounts in usd6 (1e-6 USD), prices in usd6 per coin, sizes in lots, K lots per coin. So a notional in
// usd6 is lots * px / K, and every rule below is multiplied through by K (and by 1e4 for basis points) to stay in
// integers. The entry is taken at the order's limit, the worst price the trader accepts: a rule that holds there holds
// at any fill the contract allows.
//
//   diff = |limit - stop| > 0, the stop on the losing side
//   R1  lots * limit                                         <= maxLev * deposit * K          (leverage cap)
//   R2  lots * diff * 1e4 + lots * stop * feeBps             <= maxLossBps * deposit * K      (lose at most maxLoss at the stop)
//   R3  lots * diff * 1e4 + lots * stop * feeBps
//         + lots * limit * gapBps                            <= 1e4 * deposit * K             (what's left covers a gap of G)
//   take-profit: 0 (none), or on the winning side of the limit

include "comparators.circom";
include "bitify.circom";

template OpenRules() {
    signal input side; // 1 long, 0 short
    signal input lots;
    signal input limitPx;
    signal input stopPx;
    signal input tpPx;
    signal input deposit;
    signal input K;
    signal input maxLev;
    signal input maxLossBps;
    signal input gapBps;
    signal input feeBps;

    // Ranges: these keep every product below 2^126, far from the field's size.
    component rLots = Num2Bits(40); rLots.in <== lots;
    component rLimit = Num2Bits(48); rLimit.in <== limitPx;
    component rStop = Num2Bits(48); rStop.in <== stopPx;
    component rTp = Num2Bits(48); rTp.in <== tpPx;
    component rDep = Num2Bits(48); rDep.in <== deposit;
    component rK = Num2Bits(32); rK.in <== K;
    component rLev = Num2Bits(8); rLev.in <== maxLev;
    component rLoss = Num2Bits(14); rLoss.in <== maxLossBps;
    component rGap = Num2Bits(14); rGap.in <== gapBps;
    component rFee = Num2Bits(14); rFee.in <== feeBps;

    side * (1 - side) === 0;
    component lotsZero = IsZero(); lotsZero.in <== lots; lotsZero.out === 0;
    component depZero = IsZero(); depZero.in <== deposit; depZero.out === 0;

    // diff = (2 side - 1)(limit - stop), and it must be in [1, 2^48): the stop is below a long's limit, above a short's.
    signal sgn <== 2 * side - 1;
    signal diff <== sgn * (limitPx - stopPx);
    component rDiff = Num2Bits(48); rDiff.in <== diff - 1;

    // Take-profit: none, or (2 side - 1)(tp - limit) in [1, 2^48).
    component tpNone = IsZero(); tpNone.in <== tpPx;
    signal tpDiff <== sgn * (tpPx - limitPx);
    signal tpCheck <== (1 - tpNone.out) * (tpDiff - 1);
    component rTpDiff = Num2Bits(48); rTpDiff.in <== tpCheck;

    signal depK <== deposit * K;
    signal lotsLimit <== lots * limitPx;
    signal lotsDiff <== lots * diff;
    signal lotsStop <== lots * stopPx;
    signal stopFee <== lotsStop * feeBps;
    signal lossAtStop <== lotsDiff * 10000 + stopFee;

    component r1 = LessEqThan(126);
    r1.in[0] <== lotsLimit;
    r1.in[1] <== maxLev * depK;
    r1.out === 1;

    component r2 = LessEqThan(126);
    r2.in[0] <== lossAtStop;
    r2.in[1] <== maxLossBps * depK;
    r2.out === 1;

    signal gapPart <== lotsLimit * gapBps;
    component r3 = LessEqThan(126);
    r3.in[0] <== lossAtStop + gapPart;
    r3.in[1] <== 10000 * depK;
    r3.out === 1;
}
