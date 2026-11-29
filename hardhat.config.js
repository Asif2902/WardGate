import "dotenv/config";
import { defineConfig } from "hardhat/config";
import hardhatToolboxMochaEthers from "@nomicfoundation/hardhat-toolbox-mocha-ethers";

const deployerKey = (process.env.DEPLOYER_PRIVATE_KEY || "").trim();
const hasValidKey = /^(0x)?[0-9a-fA-F]{64}$/.test(deployerKey);
const normalizedKey = hasValidKey
  ? deployerKey.startsWith("0x")
    ? deployerKey
    : `0x${deployerKey}`
  : null;

export default defineConfig({
  plugins: [hardhatToolboxMochaEthers],
  solidity: {
    version: "0.8.24",
    settings: {
      evmVersion: "cancun",
      viaIR: true,
      optimizer: {
        enabled: true,
        runs: 200,
      },
    },
  },
  networks: {
    hardhat: {
      type: "edr-simulated",
      chainType: "l1",
    },
    aevum: {
      type: "http",
      chainType: "l1",
      url: process.env.RPC_URL || "https://rpc-test.qday.info",
      chainId: Number(process.env.CHAIN_ID || 44005),
      accounts: normalizedKey ? [normalizedKey] : [],
    },
  },
});
