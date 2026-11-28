// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {PoseidonT3} from "poseidon-solidity/PoseidonT3.sol";

/// @notice The margin tree: an incremental Poseidon Merkle tree of margin notes, empty leaves 0, with the last
///         ROOT_HISTORY roots kept so a proof made against a slightly older root still verifies.
///         src/sdk/notes.ts mirrors it.
abstract contract MarginTree {
    uint256 public constant DEPTH = 20;
    uint256 public constant ROOT_HISTORY = 64;

    uint256[DEPTH] internal zeros;
    uint256[DEPTH] internal filled;
    uint256[ROOT_HISTORY] internal roots;
    uint256 public rootIndex;
    uint256 public nextLeaf;

    event Leaf(uint256 indexed index, uint256 leaf);

    constructor() {
        uint256 z = 0;
        for (uint256 i; i < DEPTH; i++) {
            zeros[i] = z;
            filled[i] = z;
            z = PoseidonT3.hash([z, z]);
        }
        roots[0] = z;
    }

    function root() public view returns (uint256) {
        return roots[rootIndex];
    }

    function isKnownRoot(uint256 r) public view returns (bool) {
        if (r == 0) return false;
        for (uint256 i; i < ROOT_HISTORY; i++) if (roots[i] == r) return true;
        return false;
    }

    function _insert(uint256 leaf) internal returns (uint256 index) {
        index = nextLeaf;
        require(index < 2 ** DEPTH, "tree full");
        uint256 cur = leaf;
        uint256 i = index;
        for (uint256 d; d < DEPTH; d++) {
            if (i & 1 == 0) {
                filled[d] = cur;
                cur = PoseidonT3.hash([cur, zeros[d]]);
            } else {
                cur = PoseidonT3.hash([filled[d], cur]);
            }
            i >>= 1;
        }
        rootIndex = (rootIndex + 1) % ROOT_HISTORY;
        roots[rootIndex] = cur;
        nextLeaf = index + 1;
        emit Leaf(index, leaf);
    }
}
