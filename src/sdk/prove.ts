/**
 * Groth16 proofs for the four circuits, in the shape the Solidity verifiers take. Works in Node and in browsers: the
 * circuit files come from a resolver (paths in Node, URLs in a browser).
 */
// @ts-expect-error snarkjs ships no types
import * as snarkjs from "snarkjs";

export type CircuitName = "open" | "own" | "claim" | "spend";

export interface SolidityProof {
  a: [bigint, bigint];
  b: [[bigint, bigint], [bigint, bigint]];
  c: [bigint, bigint];
}

export interface Proved {
  proof: SolidityProof;
  publicSignals: bigint[];
}

export type Input = Record<string, bigint | number | (bigint | number)[]>;
export type Prover = (name: CircuitName, input: Input) => Promise<Proved>;

/** Where a circuit's files are: `${base}/${name}/${name}_js/${name}.wasm` and `${base}/${name}/${name}.zkey`. */
export function proverAt(base: string): Prover {
  return async (name, input) => {
    const str = JSON.parse(JSON.stringify(input, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
    const { proof, publicSignals } = await snarkjs.groth16.fullProve(
      str,
      `${base}/${name}/${name}_js/${name}.wasm`,
      `${base}/${name}/${name}.zkey`,
      undefined,
      undefined,
      // ffjavascript's worker threads don't start under some module loaders (tsx), and a proof then never returns.
      // These circuits are small: one thread proves them in well under a second.
      { singleThread: true },
    );
    const n = (x: string) => BigInt(x);
    return {
      proof: {
        a: [n(proof.pi_a[0]), n(proof.pi_a[1])],
        // The verifier takes each G2 coordinate as (imaginary, real).
        b: [
          [n(proof.pi_b[0][1]), n(proof.pi_b[0][0])],
          [n(proof.pi_b[1][1]), n(proof.pi_b[1][0])],
        ],
        c: [n(proof.pi_c[0]), n(proof.pi_c[1])],
      },
      publicSignals: (publicSignals as string[]).map(n),
    };
  };
}
