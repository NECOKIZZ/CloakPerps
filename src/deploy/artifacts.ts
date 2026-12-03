/**
 * Hardhat's compiled artifacts, linked by hand, so deploys and the keeper run against any RPC (not only Hardhat's).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Abi, Address, Hex } from "viem";

const ROOT = join(import.meta.dirname, "..", "..");

export interface Artifact {
  abi: Abi;
  bytecode: Hex;
  linkReferences: Record<string, Record<string, { start: number; length: number }[]>>;
}

export function artifact(path: string): Artifact {
  return JSON.parse(readFileSync(join(ROOT, "artifacts", path), "utf8"));
}

export const ARTIFACTS = {
  CloakPerps: "contracts/CloakPerps.sol/CloakPerps.json",
  PerpsBatches: "contracts/PerpsBatches.sol/PerpsBatches.json",
  MockHyperCore: "contracts/test/MockHyperCore.sol/MockHyperCore.json",
  KeeperCore: "contracts/core/KeeperCore.sol/KeeperCore.json",
  ElysiumCore: "contracts/core/ElysiumCore.sol/ElysiumCore.json",
  MockElysium: "contracts/test/MockElysium.sol/MockElysium.json",
  TestUSDC: "contracts/test/TestUSDC.sol/TestUSDC.json",
  PoolCustody: "contracts/custody/PoolCustody.sol/PoolCustody.json",
  OpenVerifier: "contracts/verifiers/OpenVerifier.sol/OpenVerifier.json",
  OwnVerifier: "contracts/verifiers/OwnVerifier.sol/OwnVerifier.json",
  ClaimVerifier: "contracts/verifiers/ClaimVerifier.sol/ClaimVerifier.json",
  SpendVerifier: "contracts/verifiers/SpendVerifier.sol/SpendVerifier.json",
} as const;

/** Writes each library's address into the bytecode where the compiler left a placeholder. */
export function link(a: Artifact, libraries: Record<string, Address>): Hex {
  let code = a.bytecode.slice(2);
  for (const [file, libs] of Object.entries(a.linkReferences ?? {})) {
    for (const [name, refs] of Object.entries(libs)) {
      const addr = libraries[name] ?? libraries[`${file}:${name}`];
      if (!addr) throw new Error(`no address for library ${file}:${name}`);
      for (const { start, length } of refs) {
        code = code.slice(0, start * 2) + addr.slice(2).toLowerCase().padStart(length * 2, "0") + code.slice((start + length) * 2);
      }
    }
  }
  if (code.includes("__$")) throw new Error("unlinked library left in bytecode");
  return `0x${code}`;
}
