import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { ERC8004_REGISTRY_V2_ABI } from "../shared/abis.js";
import { StatefulWotsMerkleSigner } from "../shared/wots-merkle.js";
import { getEnvConfig, getProvider, normalizePrivateKey } from "../lib/chain.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const DEPLOYMENT_FILE = path.join(ROOT_DIR, "deployments", "aevum-v2-44005.json");
const ADMIN_PQ_FILE = path.join(ROOT_DIR, ".pq-admin-keys.local.json");
const SELLERS_LOCAL_FILE = path.join(ROOT_DIR, ".demo-sellers.local.json");

const LEGACY_REGISTRIES_V20 = [
  "0x1fC682C2FaBEbDE51bE7Fe52129953F3964Bc15C",
  "0x1826f4165e8Bc2363aeaDfA022be927266b36b1c",
];

const LEGACY_REG_V20_ABI = [
  "function isRegistered(address entity) view returns (bool)",
  "function getReputationScore(address entity) view returns (uint8)",
  "function registerFor(address entity, string agentURI) returns (uint256)",
  "function setAttestedScore(address entity, uint8 score, string reason)",
];

const DEMO_SELLER_SPECS = [
  {
    key: "weather",
    envKey: "DEMO_WEATHER_SELLER_ADDRESS",
    label: "[DEMO SELLER] Aevum Weather Telemetry API",
    route: "/api/x402/demo/weather",
    priceUnits: "50000",
    priceTusd8: "0.05",
    score: 95,
    agentURI: "/erc8004/demo-weather-seller.json",
    reason: "Demo Seller 1: Trusted Weather Telemetry Feed (95/100)",
  },
  {
    key: "marketReport",
    envKey: "DEMO_MARKET_SELLER_ADDRESS",
    label: "[DEMO SELLER] QDay Institutional Market Report API",
    route: "/api/x402/demo/market-report",
    priceUnits: "600000",
    priceTusd8: "0.60",
    score: 91,
    agentURI: "/erc8004/demo-market-report-seller.json",
    reason: "Demo Seller 2: Trusted Institutional Market Report Feed (91/100)",
  },
  {
    key: "cheapSignals",
    envKey: "DEMO_SIGNALS_SELLER_ADDRESS",
    label: "[DEMO SELLER] Unverified Alpha Signals Feed",
    route: "/api/x402/demo/cheap-signals",
    priceUnits: "50000",
    priceTusd8: "0.05",
    score: 25,
    agentURI: "/erc8004/demo-cheap-signals-seller.json",
    reason: "Demo Seller 3: Low-Score Unverified Signals Seller (25/100)",
  },
  {
    key: "bulkData",
    envKey: "DEMO_BULK_SELLER_ADDRESS",
    label: "[DEMO SELLER] QDay Full-Archive Bulk Dataset API",
    route: "/api/x402/demo/bulk-data",
    priceUnits: "1200000",
    priceTusd8: "1.20",
    score: 93,
    agentURI: "/erc8004/demo-bulk-data-seller.json",
    reason: "Demo Seller 4: Trusted Bulk Dataset Provider (93/100)",
  },
];

function upsertEnvValue(filePath, key, value) {
  let content = fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
  const regex = new RegExp(`^${key}=.*$`, "m");
  if (regex.test(content)) {
    content = content.replace(regex, `${key}=${value}`);
  } else {
    const suffix = content.endsWith("\n") || content.length === 0 ? "" : "\n";
    content += `${suffix}${key}=${value}\n`;
  }
  fs.writeFileSync(filePath, content, "utf8");
}

async function main() {
  const cfg = getEnvConfig();
  const provider = getProvider();
  const deployerKey = normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY);
  if (!deployerKey) throw new Error("DEPLOYER_PRIVATE_KEY is required in .env");
  const deployer = new ethers.Wallet(deployerKey, provider);

  let localData = fs.existsSync(SELLERS_LOCAL_FILE)
    ? JSON.parse(fs.readFileSync(SELLERS_LOCAL_FILE, "utf8"))
    : { warning: "LOCAL OWNER DEVICE ONLY — DO NOT COMMIT", sellers: {} };

  for (const spec of DEMO_SELLER_SPECS) {
    if (!localData.sellers[spec.key]?.privateKey) {
      const w = ethers.Wallet.createRandom();
      localData.sellers[spec.key] = {
        label: spec.label,
        route: spec.route,
        priceTusd8: spec.priceTusd8,
        targetScore: spec.score,
        address: w.address,
        privateKey: w.privateKey,
      };
    }
  }
  localData.updatedAt = new Date().toISOString();
  fs.writeFileSync(SELLERS_LOCAL_FILE, JSON.stringify(localData, null, 2) + "\n", "utf8");
  console.log("Saved 4 separate seller keypairs to .demo-sellers.local.json (gitignored).");

  // Load protocol admin PQ signer for V2.1-PQ ERC8004RegistryV2
  const adminPqJson = JSON.parse(fs.readFileSync(ADMIN_PQ_FILE, "utf8"));
  const adminRegSigner = new StatefulWotsMerkleSigner(adminPqJson.registryV2.signer);
  const regV21 = new ethers.Contract(cfg.registryV2Address, ERC8004_REGISTRY_V2_ABI, deployer);
  const coder = ethers.AbiCoder.defaultAbiCoder();

  const summary = {};

  for (const spec of DEMO_SELLER_SPECS) {
    const sellerAddr = localData.sellers[spec.key].address;
    console.log(`\nConfiguring ${spec.label} -> ${sellerAddr} (target score ${spec.score}/100)...`);

    // 1. Primary V2.1-PQ Registry (with WOTS+/Merkle proof)
    let regTxHash = null;
    if (!(await regV21.isRegistered(sellerAddr))) {
      const tx = await regV21.registerFor(sellerAddr, spec.agentURI);
      const rec = await tx.wait();
      regTxHash = rec.hash;
      console.log(`  Registered on V2.1-PQ Registry (${cfg.registryV2Address}): ${regTxHash}`);
    }

    const currentScore = Number(await regV21.getReputationScore(sellerAddr));
    const evalNow = await regV21.evaluateTrust(sellerAddr);
    let scoreTxHash = null;
    if (!evalNow.attested || currentScore !== spec.score) {
      const isTighten = evalNow.attested && spec.score <= Number(evalNow.attestedScore);
      let pqProof = "0x";
      if (!isTighten) {
        const nonce = await regV21.pqNonceOf(deployer.address);
        const paramsHash = ethers.keccak256(
          coder.encode(["address", "uint8", "bytes32"], [sellerAddr, spec.score, ethers.id(spec.reason)])
        );
        const digest = await regV21.computePQDigest(
          deployer.address,
          ethers.id("SET_ATTESTED_SCORE"),
          paramsHash,
          nonce
        );
        pqProof = adminRegSigner.signNext(digest).encoded;
        adminPqJson.registryV2.signer = adminRegSigner.exportState();
        fs.writeFileSync(ADMIN_PQ_FILE, JSON.stringify(adminPqJson, null, 2) + "\n", "utf8");
      }
      const tx = await regV21.setAttestedScore(sellerAddr, spec.score, spec.reason, pqProof);
      const rec = await tx.wait();
      scoreTxHash = rec.hash;
      console.log(`  Set on-chain score ${spec.score}/100 on V2.1-PQ Registry: ${scoreTxHash}`);
    }

    // 2. Sync same seller identity & score on Legacy V2.0 Registries (including 0x1826... used by 0xc5aa...!)
    for (const legRegAddr of LEGACY_REGISTRIES_V20) {
      const legReg = new ethers.Contract(legRegAddr, LEGACY_REG_V20_ABI, deployer);
      if (!(await legReg.isRegistered(sellerAddr))) {
        await (await legReg.registerFor(sellerAddr, spec.agentURI)).wait();
      }
      const legScore = Number(await legReg.getReputationScore(sellerAddr));
      if (legScore !== spec.score) {
        await (await legReg.setAttestedScore(sellerAddr, spec.score, spec.reason)).wait();
      }
      console.log(`  Synced score ${await legReg.getReputationScore(sellerAddr)}/100 on legacy registry ${legRegAddr}`);
    }

    const finalScore = Number(await regV21.getReputationScore(sellerAddr));
    upsertEnvValue(ENV_PATH, spec.envKey, sellerAddr);
    summary[spec.key] = {
      label: spec.label,
      address: sellerAddr,
      route: spec.route,
      priceUnits: spec.priceUnits,
      priceTusd8: spec.priceTusd8,
      onChainScore: finalScore,
      registerTxHash: regTxHash,
      attestTxHash: scoreTxHash,
      explorer: `${cfg.explorerUrl}/address/${sellerAddr}`,
    };
  }

  if (fs.existsSync(DEPLOYMENT_FILE)) {
    const manifest = JSON.parse(fs.readFileSync(DEPLOYMENT_FILE, "utf8"));
    manifest.demoSellers = summary;
    fs.writeFileSync(DEPLOYMENT_FILE, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }

  console.log("\n=== Demo Sellers Ready On-Chain (QDay Aevum 44005) ===");
  console.log(JSON.stringify(summary, null, 2));
}

main().catch((err) => {
  console.error("Failed to configure demo sellers:", err);
  process.exit(1);
});
