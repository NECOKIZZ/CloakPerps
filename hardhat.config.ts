import { defineConfig } from "hardhat/config";
import hardhatViem from "@nomicfoundation/hardhat-viem";

export default defineConfig({
  plugins: [hardhatViem],
  solidity: {
    version: "0.8.28",
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true, evmVersion: "cancun" },
  },
  paths: { sources: "./contracts" },
  networks: {
    // v0's pool is one contract; it may exceed 24 kB until it's split for a real deploy.
    default: { type: "edr-simulated", allowUnlimitedContractSize: true },
  },
});
