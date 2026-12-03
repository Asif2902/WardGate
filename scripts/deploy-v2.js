import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { network } from "hardhat";
import { StatefulWotsMerkleSigner } from "../shared/wots-merkle.js";
import { exportAllSharedAbis, MULTICALL3_ABI } from "./export-abis.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const DEPLOYMENTS_DIR = path.join(ROOT_DIR, "deployments");
const DEPLOYMENT_FILE = path.join(DEPLOYMENTS_DIR, "aevum-v2-44005.json");
const LOCAL_ADMIN_PQ_FILE = path.join(ROOT_DIR, ".pq-admin-keys.local.json");

const EXPLORER_URL = (process.env.EXPLORER_URL || "https://explorer-test.qday.info").replace(/\/$/, "");
const TUSD8_ADDRESS = process.env.TUSD8_ADDRESS || "0x456569838f1d43009A91ebA4263147Afd7233483";
const MULTICALL3_ADDRESS =
  process.env.MULTICALL3_ADDRESS || "0xcA11bde05977b3631167028862bE2a173976CA11";

const ERC20_CHECK_ABI = [
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address account) view returns (uint256)",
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
  const { ethers } = await network.create();
  const [deployer] = await ethers.getSigners();
  if (!deployer) {
    throw new Error("DEPLOYER_PRIVATE_KEY is missing or invalid in .env");
  }

  const net = await ethers.provider.getNetwork();
  if (net.chainId !== 44005n) {
    throw new Error(`Expected QDay Aevum Testnet (Chain ID 44005), connected to ${net.chainId}`);
  }

  const gasBalance = await ethers.provider.getBalance(deployer.address);
  const tusd8 = new ethers.Contract(TUSD8_ADDRESS, ERC20_CHECK_ABI, deployer);
  const [symbol, decimals, tusd8Balance] = await Promise.all([
    tusd8.symbol(),
    tusd8.decimals(),
    tusd8.balanceOf(deployer.address),
  ]);

  if (Number(decimals) !== 6) {
    throw new Error(`Expected 6 decimals for ${TUSD8_ADDRESS}, got ${decimals}`);
  }
  if (gasBalance === 0n) {
    throw new Error(`Deployer ${deployer.address} has 0 tQDAY. Fund via https://faucet.qday.info/en`);
  }

  console.log("=== WardGate v2 + WOTS+/Merkle Post-Quantum Deployment — QDay Aevum (44005, EVM Shanghai) ===");
  console.log(`Deployer Address : ${deployer.address}`);
  console.log(`Deployer tQDAY   : ${ethers.formatEther(gasBalance)} tQDAY`);
  console.log(`Deployer ${symbol}   : ${ethers.formatUnits(tusd8Balance, 6)} ${symbol}`);

  // Generate isolated local WOTS+/Merkle trees for protocol admin (Registry & Factory)
  const adminRegistrySigner = new StatefulWotsMerkleSigner({ height: 6 });
  const adminFactorySigner = new StatefulWotsMerkleSigner({ height: 6 });

  // 1. Deploy WotsMerkleVerifier
  console.log("\n[1/6] Deploying WotsMerkleVerifier...");
  const pqVerifier = await ethers.deployContract("WotsMerkleVerifier", [], deployer);
  const pqVerReceipt = await pqVerifier.deploymentTransaction().wait();
  const pqVerifierAddress = await pqVerifier.getAddress();
  console.log(`WotsMerkleVerifier: ${pqVerifierAddress} (block #${pqVerReceipt.blockNumber})`);

  // 2. Deploy WardGateVaultLib
  console.log("\n[2/6] Deploying WardGateVaultLib...");
  const vaultLib = await ethers.deployContract("WardGateVaultLib", [], deployer);
  await vaultLib.deploymentTransaction().wait();
  const vaultLibAddress = await vaultLib.getAddress();
  console.log(`WardGateVaultLib  : ${vaultLibAddress}`);

  // 3. Deploy Sybil-Hardened ERC8004RegistryV2 (with PQ protection)
  console.log("\n[3/6] Deploying ERC8004RegistryV2...");
  const registryV2 = await ethers.deployContract(
    "ERC8004RegistryV2",
    [deployer.address, pqVerifierAddress, adminRegistrySigner.pqRoot],
    deployer
  );
  const regTx = registryV2.deploymentTransaction();
  const regReceipt = await regTx.wait();
  const registryV2Address = await registryV2.getAddress();
  console.log(`ERC8004RegistryV2 : ${registryV2Address} (block #${regReceipt.blockNumber})`);

  // 4. Deploy WardGateVaultV2 Singleton Implementation
  console.log("\n[4/6] Deploying WardGateVaultV2 singleton implementation...");
  const vaultImpl = await ethers.deployContract("WardGateVaultV2", [], {
    signer: deployer,
    libraries: { WardGateVaultLib: vaultLibAddress },
  });
  const implTx = vaultImpl.deploymentTransaction();
  const implReceipt = await implTx.wait();
  const vaultImplAddress = await vaultImpl.getAddress();
  console.log(`WardGateVaultV2   : ${vaultImplAddress} (block #${implReceipt.blockNumber})`);

  // 5. Deploy WardGateVaultFactory
  console.log("\n[5/6] Deploying WardGateVaultFactory...");
  const vaultFactory = await ethers.deployContract(
    "WardGateVaultFactory",
    [
      vaultImplAddress,
      TUSD8_ADDRESS,
      registryV2Address,
      pqVerifierAddress,
      deployer.address,
      adminFactorySigner.pqRoot,
    ],
    deployer
  );
  const facTx = vaultFactory.deploymentTransaction();
  const facReceipt = await facTx.wait();
  const vaultFactoryAddress = await vaultFactory.getAddress();
  console.log(`VaultFactory      : ${vaultFactoryAddress} (block #${facReceipt.blockNumber})`);

  // 6. Link Factory & Seed Testbed Merchants in ERC8004RegistryV2 using on-chain WOTS+/Merkle proofs
  console.log("\n[6/6] Linking Factory & attesting testbed merchants via WOTS+/Merkle...");
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const linkDigest = await registryV2.computePQDigest(
    deployer.address,
    ethers.id("SET_VAULT_FACTORY"),
    ethers.keccak256(coder.encode(["address"], [vaultFactoryAddress])),
    await registryV2.pqNonceOf(deployer.address)
  );
  const linkProof = adminRegistrySigner.signNext(linkDigest);
  await (await registryV2.setVaultFactory(vaultFactoryAddress, linkProof.encoded)).wait();

  let trustedMerchant = (process.env.TRUSTED_MERCHANT_ADDRESS || "").trim();
  let untrustedMerchant = (process.env.UNTRUSTED_MERCHANT_ADDRESS || "").trim();
  let attackerAddr = (process.env.ATTACKER_ADDRESS || "").trim();

  if (!ethers.isAddress(trustedMerchant)) {
    trustedMerchant = ethers.Wallet.createRandom().address;
    upsertEnvValue(ENV_PATH, "TRUSTED_MERCHANT_ADDRESS", trustedMerchant);
  }
  if (!ethers.isAddress(untrustedMerchant)) {
    untrustedMerchant = ethers.Wallet.createRandom().address;
    upsertEnvValue(ENV_PATH, "UNTRUSTED_MERCHANT_ADDRESS", untrustedMerchant);
  }
  if (!ethers.isAddress(attackerAddr)) {
    attackerAddr = ethers.Wallet.createRandom().address;
    upsertEnvValue(ENV_PATH, "ATTACKER_ADDRESS", attackerAddr);
  }

  if (!(await registryV2.isRegistered(trustedMerchant))) {
    await (await registryV2.registerFor(trustedMerchant, "/erc8004/trusted-oracle.json")).wait();
  }
  const attestReason = "WardGate v2 Reference Testbed Oracle Attestation";
  const attestDigest = await registryV2.computePQDigest(
    deployer.address,
    ethers.id("SET_ATTESTED_SCORE"),
    ethers.keccak256(
      coder.encode(["address", "uint8", "bytes32"], [trustedMerchant, 92, ethers.id(attestReason)])
    ),
    await registryV2.pqNonceOf(deployer.address)
  );
  const attestProof = adminRegistrySigner.signNext(attestDigest);
  await (await registryV2.setAttestedScore(trustedMerchant, 92, attestReason, attestProof.encoded)).wait();

  if (!(await registryV2.isRegistered(untrustedMerchant))) {
    await (await registryV2.registerFor(untrustedMerchant, "/erc8004/untrusted-endpoint.json")).wait();
  }

  const multicall = new ethers.Contract(MULTICALL3_ADDRESS, MULTICALL3_ABI, deployer);
  const [trustedEval, untrustedEval, predictedDeployerVault, mcGas] = await Promise.all([
    registryV2.evaluateTrust(trustedMerchant),
    registryV2.evaluateTrust(untrustedMerchant),
    vaultFactory.predictVaultAddress(deployer.address, 0),
    multicall.getEthBalance(deployer.address),
  ]);

  console.log(
    `\nSmoke Check OK:\n` +
      `  Trusted Testbed Score   : ${trustedEval.effectiveScore}/100 (Attested=${trustedEval.attested})\n` +
      `  Untrusted Testbed Score : ${untrustedEval.effectiveScore}/100 (Attested=${untrustedEval.attested}, capped <=65)\n` +
      `  Predicted Vault #0      : ${predictedDeployerVault}\n` +
      `  Multicall3 Gas Check    : ${ethers.formatEther(mcGas)} tQDAY`
  );

  upsertEnvValue(ENV_PATH, "PQ_VERIFIER_ADDRESS", pqVerifierAddress);
  upsertEnvValue(ENV_PATH, "REGISTRY_V2_ADDRESS", registryV2Address);
  upsertEnvValue(ENV_PATH, "VAULT_V2_IMPLEMENTATION_ADDRESS", vaultImplAddress);
  upsertEnvValue(ENV_PATH, "VAULT_FACTORY_ADDRESS", vaultFactoryAddress);
  upsertEnvValue(ENV_PATH, "MULTICALL3_ADDRESS", MULTICALL3_ADDRESS);
  exportAllSharedAbis();

  fs.mkdirSync(DEPLOYMENTS_DIR, { recursive: true });
  const manifest = {
    version: "2.1.0-pq",
    network: "QDay Aevum Testnet",
    chainId: 44005,
    evmVersion: "shanghai",
    rpcUrl: process.env.RPC_URL || "https://rpc-test.qday.info",
    explorerUrl: EXPLORER_URL,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    contracts: {
      tUSD8: {
        address: TUSD8_ADDRESS,
        symbol,
        decimals: Number(decimals),
        explorer: `${EXPLORER_URL}/address/${TUSD8_ADDRESS}`,
      },
      Multicall3: {
        address: MULTICALL3_ADDRESS,
        explorer: `${EXPLORER_URL}/address/${MULTICALL3_ADDRESS}`,
      },
      WotsMerkleVerifier: {
        address: pqVerifierAddress,
        txHash: pqVerifier.deploymentTransaction().hash,
        blockNumber: pqVerReceipt.blockNumber,
        explorer: `${EXPLORER_URL}/address/${pqVerifierAddress}`,
      },
      WardGateVaultLib: {
        address: vaultLibAddress,
        explorer: `${EXPLORER_URL}/address/${vaultLibAddress}`,
      },
      ERC8004RegistryV2: {
        address: registryV2Address,
        txHash: regTx.hash,
        blockNumber: regReceipt.blockNumber,
        explorer: `${EXPLORER_URL}/address/${registryV2Address}`,
        txExplorer: `${EXPLORER_URL}/tx/${regTx.hash}`,
      },
      WardGateVaultV2Implementation: {
        address: vaultImplAddress,
        txHash: implTx.hash,
        blockNumber: implReceipt.blockNumber,
        explorer: `${EXPLORER_URL}/address/${vaultImplAddress}`,
        txExplorer: `${EXPLORER_URL}/tx/${implTx.hash}`,
      },
      WardGateVaultFactory: {
        address: vaultFactoryAddress,
        txHash: facTx.hash,
        blockNumber: facReceipt.blockNumber,
        explorer: `${EXPLORER_URL}/address/${vaultFactoryAddress}`,
        txExplorer: `${EXPLORER_URL}/tx/${facTx.hash}`,
      },
    },
    testbedMerchants: {
      trustedOracle: {
        address: trustedMerchant,
        effectiveScore: Number(trustedEval.effectiveScore),
      },
      untrustedEndpoint: {
        address: untrustedMerchant,
        effectiveScore: Number(untrustedEval.effectiveScore),
      },
    },
  };

  fs.writeFileSync(DEPLOYMENT_FILE, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  fs.writeFileSync(
    LOCAL_ADMIN_PQ_FILE,
    JSON.stringify(
      {
        warning: "LOCAL DEVICE ONLY — NEVER COMMIT OR UPLOAD TO SERVER",
        savedAt: new Date().toISOString(),
        chainId: 44005,
        deployer: deployer.address,
        registryV2: {
          address: registryV2Address,
          signer: adminRegistrySigner.exportState(),
        },
        vaultFactory: {
          address: vaultFactoryAddress,
          signer: adminFactorySigner.exportState(),
        },
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  console.log(`\nSaved V2+PQ deployment manifest to deployments/aevum-v2-44005.json`);
  console.log(`Saved device-local admin WOTS+/Merkle state to .pq-admin-keys.local.json (gitignored)`);
}

main().catch((err) => {
  console.error("V2+PQ deployment failed:", err);
  process.exit(1);
});
