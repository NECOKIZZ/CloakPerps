pragma circom 2.1.6;

// Cloaked Perps notes (docs/PROTOCOL.md).
//
//   owner key        ownerPk  = Poseidon(secret)
//   margin note      leaf     = Poseidon(1, amount, ownerPk, salt)        a leaf of the margin tree
//   its nullifier    null     = Poseidon(salt, secret)
//   position note    commit   = Poseidon(2, market, side, lots, limitPx, stopPx, tpPx, deposit, ownerPk, salt)
//
// A margin note is private: its amount, owner and which leaf it is stay hidden. A position note's order (market, side,
// lots, limit, stop, take-profit) is public, as the books need it; its deposit and owner stay hidden.

include "poseidon.circom";
include "bitify.circom";

template OwnerKey() {
    signal input secret;
    signal output pk;
    component h = Poseidon(1);
    h.inputs[0] <== secret;
    pk <== h.out;
}

template MarginLeaf() {
    signal input amount;
    signal input ownerPk;
    signal input salt;
    signal output leaf;
    component h = Poseidon(4);
    h.inputs[0] <== 1;
    h.inputs[1] <== amount;
    h.inputs[2] <== ownerPk;
    h.inputs[3] <== salt;
    leaf <== h.out;
}

template Nullifier() {
    signal input salt;
    signal input secret;
    signal output out;
    component h = Poseidon(2);
    h.inputs[0] <== salt;
    h.inputs[1] <== secret;
    out <== h.out;
}

template PositionCommit() {
    signal input market;
    signal input side;
    signal input lots;
    signal input limitPx;
    signal input stopPx;
    signal input tpPx;
    signal input deposit;
    signal input ownerPk;
    signal input salt;
    signal output commit;
    component h = Poseidon(10);
    h.inputs[0] <== 2;
    h.inputs[1] <== market;
    h.inputs[2] <== side;
    h.inputs[3] <== lots;
    h.inputs[4] <== limitPx;
    h.inputs[5] <== stopPx;
    h.inputs[6] <== tpPx;
    h.inputs[7] <== deposit;
    h.inputs[8] <== ownerPk;
    h.inputs[9] <== salt;
    commit <== h.out;
}

// x < 2^n
template Bits(n) {
    signal input in;
    component b = Num2Bits(n);
    b.in <== in;
}
