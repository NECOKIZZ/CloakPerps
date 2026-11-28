/** Proving in Node, from keys/ (the committed keys the deployed verifiers match). */
import { join } from "node:path";
import { proverAt, type CircuitName, type Input } from "./prove.ts";

export const prove = proverAt(join(import.meta.dirname, "..", "..", "keys"));

/** Whether a witness exists: the circuit's constraints hold for this input. */
export async function satisfies(name: CircuitName, input: Input): Promise<boolean> {
  try {
    await prove(name, input);
    return true;
  } catch {
    return false;
  }
}
