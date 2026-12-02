import { defineConfig } from "hardhat/config";
import hardhatViem from "@nomicfoundation/hardhat-viem";

export default defineConfig({
  plugins: [hardhatViem],
  solidity: {
    version: "0.8.28",
    settings: { optimizer: { enabled: true, runs: 1 }, viaIR: true, evmVersion: "cancun" },
    // Libraries deployed on their own and linked into the pool.
    npmFilesToBuild: ["poseidon-solidity/PoseidonT3.sol", "poseidon-solidity/PoseidonT5.sol"],
  },
  paths: { sources: "./contracts" },
  networks: {
    // Real chains' 24 kB limit holds here too: the pool is split (CloakPerps + PerpsBatches) to fit it.
    default: { type: "edr-simulated" },
  },
});
