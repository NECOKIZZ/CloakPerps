pragma circom 2.1.6;

// Open a position: spend a margin note, lock `deposit` of it in a new position note, pay the open fee, and keep the
// rest as a change note. The order (market, side, lots, limit, stop, take-profit) is public and obeys the open rules
// at the market's parameters, which the contract supplies. The margin note, the deposit and the owner stay private.

include "lib/notes.circom";
include "lib/merkle.circom";
include "lib/rules.circom";

template Open(depth) {
    // public
    signal input root;
    signal input nullifier;
    signal input changeCommit;
    signal input positionCommit;
    signal input market;
    signal input side;
    signal input lots;
    signal input limitPx;
    signal input stopPx;
    signal input tpPx;
    signal input openFee;
    signal input K;
    signal input maxLev;
    signal input maxLossBps;
    signal input gapBps;
    signal input feeBps;
    // private
    signal input amount;
    signal input secret;
    signal input salt;
    signal input pathElements[depth];
    signal input pathIndices[depth];
    signal input deposit;
    signal input changeSalt;
    signal input positionSalt;

    component pk = OwnerKey(); pk.secret <== secret;

    component leaf = MarginLeaf();
    leaf.amount <== amount; leaf.ownerPk <== pk.pk; leaf.salt <== salt;
    component mr = MerkleRoot(depth);
    mr.leaf <== leaf.leaf;
    for (var i = 0; i < depth; i++) { mr.pathElements[i] <== pathElements[i]; mr.pathIndices[i] <== pathIndices[i]; }
    mr.root === root;

    component nf = Nullifier(); nf.salt <== salt; nf.secret <== secret;
    nf.out === nullifier;

    // change = amount - deposit - openFee >= 0
    signal change <== amount - deposit - openFee;
    component rAmount = Num2Bits(48); rAmount.in <== amount;
    component rFee = Num2Bits(48); rFee.in <== openFee;
    component rChange = Num2Bits(48); rChange.in <== change;
    component ch = MarginLeaf();
    ch.amount <== change; ch.ownerPk <== pk.pk; ch.salt <== changeSalt;
    ch.leaf === changeCommit;

    component rules = OpenRules();
    rules.side <== side; rules.lots <== lots; rules.limitPx <== limitPx; rules.stopPx <== stopPx; rules.tpPx <== tpPx;
    rules.deposit <== deposit; rules.K <== K; rules.maxLev <== maxLev; rules.maxLossBps <== maxLossBps;
    rules.gapBps <== gapBps; rules.feeBps <== feeBps;

    component pos = PositionCommit();
    pos.market <== market; pos.side <== side; pos.lots <== lots; pos.limitPx <== limitPx; pos.stopPx <== stopPx;
    pos.tpPx <== tpPx; pos.deposit <== deposit; pos.ownerPk <== pk.pk; pos.salt <== positionSalt;
    pos.commit === positionCommit;
}

component main {public [root, nullifier, changeCommit, positionCommit, market, side, lots, limitPx, stopPx, tpPx,
    openFee, K, maxLev, maxLossBps, gapBps, feeBps]} = Open(20);
