pragma circom 2.1.6;

// Claim a closed position: its deposit plus the gain, less the loss (both public, worked out by the contract from the
// fills and funding), becomes a new margin note. What the deposit can't cover is a public deficit, which the backup
// fund pays. The deposit and the new note's amount stay private.
//
//   out - deficit = deposit + gain - loss,  out * deficit = 0,  both >= 0

include "lib/notes.circom";

template Claim() {
    // public
    signal input positionCommit;
    signal input market;
    signal input side;
    signal input lots;
    signal input limitPx;
    signal input stopPx;
    signal input tpPx;
    signal input gain;
    signal input loss;
    signal input deficit;
    signal input newCommit;
    // private
    signal input deposit;
    signal input secret;
    signal input positionSalt;
    signal input out;
    signal input newSalt;

    component pk = OwnerKey(); pk.secret <== secret;
    component pos = PositionCommit();
    pos.market <== market; pos.side <== side; pos.lots <== lots; pos.limitPx <== limitPx; pos.stopPx <== stopPx;
    pos.tpPx <== tpPx; pos.deposit <== deposit; pos.ownerPk <== pk.pk; pos.salt <== positionSalt;
    pos.commit === positionCommit;

    component rGain = Num2Bits(64); rGain.in <== gain;
    component rLoss = Num2Bits(64); rLoss.in <== loss;
    component rDef = Num2Bits(64); rDef.in <== deficit;
    component rOut = Num2Bits(64); rOut.in <== out;
    out - deficit === deposit + gain - loss;
    out * deficit === 0;

    component nn = MarginLeaf();
    nn.amount <== out; nn.ownerPk <== pk.pk; nn.salt <== newSalt;
    nn.leaf === newCommit;
}

component main {public [positionCommit, market, side, lots, limitPx, stopPx, tpPx, gain, loss, deficit, newCommit]} = Claim();
