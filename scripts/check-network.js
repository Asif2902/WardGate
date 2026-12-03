import "dotenv/config";
import { ethers } from "ethers";

const RPC_URL = process.env.RPC_URL || "https://rpc-test.qday.info";
const EXPECTED_CHAIN_ID = BigInt(process.env.CHAIN_ID || 44005);
const TUSD8_ADDRESS = process.env.TUSD8_ADDRESS || "0x456569838f1d43009A91ebA4263147Afd7233483";

const ERC20_METADATA_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function totalSupply() view returns (uint256)",
];

async function main() {
  console.log("=== WardGate QDay Aevum Testnet Read-Only Health Check ===");
  console.log(`RPC URL        : ${RPC_URL}`);
  console.log(`Expected Chain : ${EXPECTED_CHAIN_ID} (0x${EXPECTED_CHAIN_ID.toString(16).toUpperCase()})`);

  const provider = new ethers.JsonRpcProvider(RPC_URL);
  const network = await provider.getNetwork();
  if (network.chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(`Chain ID mismatch: expected ${EXPECTED_CHAIN_ID}, got ${network.chainId}`);
  }

  const [clientVersion, block, feeData, tokenCode, push0Res, mcopyRes, tstoreRes] = await Promise.all([
    provider.send("web3_clientVersion", []),
    provider.getBlock("latest"),
    provider.getFeeData(),
    provider.getCode(TUSD8_ADDRESS),
    // Shanghai PUSH0 (0x5f): PUSH0; PUSH1 0x00; MSTORE; PUSH1 0x20; PUSH1 0x00; RETURN
    provider
      .send("eth_call", [{ data: "0x5f60005260206000f3" }, "latest"])
      .then((res) => ({ supported: res === "0x" + "00".repeat(32), raw: res }))
      .catch((err) => ({ supported: false, error: err?.error?.message || err.message })),
    // Cancun MCOPY (0x5e): PUSH1 0x20; PUSH1 0x00; PUSH1 0x00; MCOPY; STOP
    provider
      .send("eth_call", [{ data: "0x6020600060005e00" }, "latest"])
      .then(() => ({ supported: true }))
      .catch((err) => ({ supported: false, error: err?.error?.message || err.message })),
    // Cancun TSTORE (0x5d): PUSH1 0x01; PUSH1 0x00; TSTORE; STOP
    provider
      .send("eth_call", [{ data: "0x600160005d00" }, "latest"])
      .then(() => ({ supported: true }))
      .catch((err) => ({ supported: false, error: err?.error?.message || err.message })),
  ]);

  const detectedEvmVersion = mcopyRes.supported && tstoreRes.supported
    ? "cancun"
    : push0Res.supported
      ? "shanghai"
      : "paris";

  console.log(`Connected Chain: ${network.chainId} (VERIFIED)`);
  console.log(`Node Client    : ${clientVersion}`);
  console.log(`Latest Block   : #${block.number} (${new Date(block.timestamp * 1000).toISOString()})`);
  console.log(`Gas Price      : ${feeData.gasPrice ? ethers.formatUnits(feeData.gasPrice, "gwei") + " gwei" : "n/a"}`);
  console.log(`Shanghai PUSH0 : ${push0Res.supported ? "SUPPORTED" : `UNSUPPORTED (${push0Res.error})`}`);
  console.log(`Cancun MCOPY   : ${mcopyRes.supported ? "SUPPORTED" : `UNSUPPORTED (${mcopyRes.error})`}`);
  console.log(`Cancun TSTORE  : ${tstoreRes.supported ? "SUPPORTED" : `UNSUPPORTED (${tstoreRes.error})`}`);
  console.log(`Target EVM     : ${detectedEvmVersion}`);

  if (!tokenCode || tokenCode === "0x") {
    throw new Error(`No contract bytecode found at TUSD8_ADDRESS=${TUSD8_ADDRESS}`);
  }

  const tusd8 = new ethers.Contract(TUSD8_ADDRESS, ERC20_METADATA_ABI, provider);
  const [name, symbol, decimals, totalSupply] = await Promise.all([
    tusd8.name(),
    tusd8.symbol(),
    tusd8.decimals(),
    tusd8.totalSupply(),
  ]);

  console.log(`tUSD8 Address  : ${TUSD8_ADDRESS}`);
  console.log(`tUSD8 Name     : ${name}`);
  console.log(`tUSD8 Symbol   : ${symbol}`);
  console.log(`tUSD8 Decimals : ${decimals}`);
  console.log(`tUSD8 Supply   : ${ethers.formatUnits(totalSupply, decimals)} ${symbol}`);

  if (Number(decimals) !== 6) {
    throw new Error(`Expected tUSD8 decimals === 6, got ${decimals}`);
  }

  console.log("STATUS         : OK — QDay Aevum Testnet and 6-decimal tUSD8 verified live.");
}

main().catch((err) => {
  console.error("Health check failed:", err.message || err);
  process.exit(1);
});
