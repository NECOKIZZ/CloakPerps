pragma circom 2.1.6;

// Prove you own a position note, for one action (`action` names it: a close at a limit, or a cancel). Groth16 binds
// every public input, so the proof can't be reused for another action.

include "lib/notes.circom";

template Own() {
    // public
    signal input positionCommit;
    signal input market;
    signal input side;
    signal input lots;
    signal input limitPx;
    signal input stopPx;
    signal input tpPx;
    signal input action;
    // private
    signal input deposit;
    signal input secret;
    signal input positionSalt;

    component pk = OwnerKey(); pk.secret <== secret;
    component pos = PositionCommit();
    pos.market <== market; pos.side <== side; pos.lots <== lots; pos.limitPx <== limitPx; pos.stopPx <== stopPx;
    pos.tpPx <== tpPx; pos.deposit <== deposit; pos.ownerPk <== pk.pk; pos.salt <== positionSalt;
    pos.commit === positionCommit;

    signal actionSquared <== action * action;
}

component main {public [positionCommit, market, side, lots, limitPx, stopPx, tpPx, action]} = Own();
