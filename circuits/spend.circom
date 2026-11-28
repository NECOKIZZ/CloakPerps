pragma circom 2.1.6;

// Spend a margin note: `amountOut` leaves the pool (to `recipient`, which the proof binds), the rest stays as a
// change note.

include "lib/notes.circom";
include "lib/merkle.circom";

template Spend(depth) {
    // public
    signal input root;
    signal input nullifier;
    signal input changeCommit;
    signal input amountOut;
    signal input recipient;
    // private
    signal input amount;
    signal input secret;
    signal input salt;
    signal input pathElements[depth];
    signal input pathIndices[depth];
    signal input changeSalt;

    component pk = OwnerKey(); pk.secret <== secret;
    component leaf = MarginLeaf();
    leaf.amount <== amount; leaf.ownerPk <== pk.pk; leaf.salt <== salt;
    component mr = MerkleRoot(depth);
    mr.leaf <== leaf.leaf;
    for (var i = 0; i < depth; i++) { mr.pathElements[i] <== pathElements[i]; mr.pathIndices[i] <== pathIndices[i]; }
    mr.root === root;

    component nf = Nullifier(); nf.salt <== salt; nf.secret <== secret;
    nf.out === nullifier;

    component rAmount = Num2Bits(48); rAmount.in <== amount;
    component rOut = Num2Bits(48); rOut.in <== amountOut;
    signal change <== amount - amountOut;
    component rChange = Num2Bits(48); rChange.in <== change;
    component ch = MarginLeaf();
    ch.amount <== change; ch.ownerPk <== pk.pk; ch.salt <== changeSalt;
    ch.leaf === changeCommit;

    signal recipientSquared <== recipient * recipient;
}

component main {public [root, nullifier, changeCommit, amountOut, recipient]} = Spend(20);
