import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { ERC20_ABI, ERC8004_REGISTRY_ABI, WARDGATE_VAULT_ABI } from "../shared/abis.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const DEPLOYMENT_FILE = path.join(ROOT_DIR, "deployments", "aevum-44005.json");

const RPC_URL = process.env.RPC_URL || "https://rpc-test.qday.info";
const EXPLORER_URL = (process.env.EXPLORER_URL || "https://explorer-test.qday.info").replace(/\/$/, "");
const TUSD8_ADDRESS = process.env.TUSD8_ADDRESS || "0x456569838f1d43009A91ebA4263147Afd7233483";

function normalizeKey(raw) {
  const trimmed = (raw || "").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) return null;
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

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
  const deployerKey = normalizeKey(process.env.DEPLOYER_PRIVATE_KEY);
  if (!deployerKey) {
    throw new Error("DEPLOYER_PRIVATE_KEY is missing or invalid in .env");
  }

  const registryAddress = (process.env.REGISTRY_ADDRESS || "").trim();
  const vaultAddress = (process.env.VAULT_ADDRESS || "").trim();
  if (!ethers.isAddress(registryAddress) || !ethers.isAddress(vaultAddress)) {
    throw new Error("REGISTRY_ADDRESS or VAULT_ADDRESS missing in .env. Run deploy:aevum first.");
  }

  const provider = new ethers.JsonRpcProvider(RPC_URL, 44005, { staticNetwork: true });
  const deployer = new ethers.Wallet(deployerKey, provider);
  const tusd8 = new ethers.Contract(TUSD8_ADDRESS, ERC20_ABI, deployer);
  const registry = new ethers.Contract(registryAddress, ERC8004_REGISTRY_ABI, deployer);
  const vault = new ethers.Contract(vaultAddress, WARDGATE_VAULT_ABI, deployer);

  const txRecords = [];
  const recordTx = (label, tx, receipt) => {
    const entry = {
      label,
      txHash: tx.hash,
      blockNumber: receipt.blockNumber,
      explorer: `${EXPLORER_URL}/tx/${tx.hash}`,
    };
    txRecords.push(entry);
    console.log(`  -> ${label}: ${entry.explorer} (block #${receipt.blockNumber})`);
  };

  console.log("=== WardGate Live Testnet Bootstrap — QDay Aevum (44005) ===");
  console.log(`Owner Wallet : ${deployer.address}`);

  // 1. Ensure scoped ephemeral agent session key (separate from owner wallet)
  let agentKey = normalizeKey(process.env.AGENT_SESSION_PRIVATE_KEY);
  if (!agentKey) {
    const freshAgent = ethers.Wallet.createRandom();
    agentKey = freshAgent.privateKey;
    upsertEnvValue(ENV_PATH, "AGENT_SESSION_PRIVATE_KEY", agentKey);
    console.log(`Generated fresh scoped ephemeral agent session key: ${freshAgent.address} (saved to .env)`);
  }
  const agentWallet = new ethers.Wallet(agentKey, provider);
  console.log(`Agent Key    : ${agentWallet.address}`);

  // Fund ephemeral agent key with small tQDAY gas stipend only (zero tUSD8)
  const agentGasBal = await provider.getBalance(agentWallet.address);
  const minAgentGas = ethers.parseEther("0.03");
  const stipend = ethers.parseEther("0.05");
  if (agentGasBal < minAgentGas) {
    console.log(`\n[1/5] Funding ephemeral agent key with 0.05 tQDAY gas stipend...`);
    const tx = await deployer.sendTransaction({ to: agentWallet.address, value: stipend });
    const receipt = await tx.wait();
    recordTx("fund_agent_gas", tx, receipt);
  } else {
    console.log(`\n[1/5] Ephemeral agent key already has ${ethers.formatEther(agentGasBal)} tQDAY gas.`);
  }

  // 2. Ensure merchant & security test addresses exist in .env
  let trustedMerchant = (process.env.TRUSTED_MERCHANT_ADDRESS || "").trim();
  if (!ethers.isAddress(trustedMerchant)) {
    trustedMerchant = ethers.Wallet.createRandom().address;
    upsertEnvValue(ENV_PATH, "TRUSTED_MERCHANT_ADDRESS", trustedMerchant);
  }

  let untrustedMerchant = (process.env.UNTRUSTED_MERCHANT_ADDRESS || "").trim();
  if (!ethers.isAddress(untrustedMerchant)) {
    untrustedMerchant = ethers.Wallet.createRandom().address;
    upsertEnvValue(ENV_PATH, "UNTRUSTED_MERCHANT_ADDRESS", untrustedMerchant);
  }

  let attackerAddress = (process.env.ATTACKER_ADDRESS || "").trim();
  if (!ethers.isAddress(attackerAddress)) {
    attackerAddress = ethers.Wallet.createRandom().address;
    upsertEnvValue(ENV_PATH, "ATTACKER_ADDRESS", attackerAddress);
  }

  console.log(`Trusted x402 Merchant   : ${trustedMerchant}`);
  console.log(`Untrusted x402 Merchant : ${untrustedMerchant}`);
  console.log(`Prompt-Inject Target    : ${attackerAddress}`);

  // 3. Register ERC-8004 Identities & Reputation Scores
  console.log(`\n[2/5] Configuring live ERC-8004 identities & trust scores...`);
  if (!(await registry.isRegistered(trustedMerchant))) {
    const tx = await registry.registerFor(
      trustedMerchant,
      "/erc8004/trusted-oracle.json"
    );
    const receipt = await tx.wait();
    recordTx("register_trusted_merchant", tx, receipt);
  }
  const currentTrustedScore = Number(await registry.getReputationScore(trustedMerchant));
  if (currentTrustedScore < 90) {
    const tx = await registry.setScore(trustedMerchant, 92, "verified_x402_oracle_provider");
    const receipt = await tx.wait();
    recordTx("set_trusted_score_92", tx, receipt);
  }

  if (!(await registry.isRegistered(untrustedMerchant))) {
    const tx = await registry.registerFor(
      untrustedMerchant,
      "/erc8004/untrusted-endpoint.json"
    );
    const receipt = await tx.wait();
    recordTx("register_untrusted_merchant", tx, receipt);
  }
  const currentUntrustedScore = Number(await registry.getReputationScore(untrustedMerchant));
  if (currentUntrustedScore !== 20) {
    const tx = await registry.setScore(untrustedMerchant, 20, "unverified_new_x402_endpoint");
    const receipt = await tx.wait();
    recordTx("set_untrusted_score_20", tx, receipt);
  }

  // 4. Approve & deposit initial tUSD8 liquidity into WardGateVault
  console.log(`\n[3/5] Checking & depositing live tUSD8 liquidity into WardGateVault...`);
  const [ownerTusd8Bal, currentVaultBal] = await Promise.all([
    tusd8.balanceOf(deployer.address),
    vault.vaultBalance(),
  ]);
  console.log(`  Owner tUSD8 Balance : ${ethers.formatUnits(ownerTusd8Bal, 6)} tUSD8`);
  console.log(`  Vault tUSD8 Balance : ${ethers.formatUnits(currentVaultBal, 6)} tUSD8`);

  const targetInitialDeposit = ethers.parseUnits("25", 6); // 25 tUSD8
  const minDesiredVaultBal = ethers.parseUnits("2", 6);
  if (currentVaultBal < minDesiredVaultBal && ownerTusd8Bal > 0n) {
    // Deposit 60% of available owner balance (capped at 25 tUSD8), preserving 40% in owner wallet for UI deposit tests
    const sixtyPct = (ownerTusd8Bal * 60n) / 100n;
    const depositAmount = ownerTusd8Bal >= targetInitialDeposit * 2n
      ? targetInitialDeposit
      : sixtyPct > 0n
        ? sixtyPct
        : ownerTusd8Bal;

    const currentAllowance = await tusd8.allowance(deployer.address, vaultAddress);
    if (currentAllowance < depositAmount) {
      const approveTx = await tusd8.approve(vaultAddress, depositAmount);
      const approveReceipt = await approveTx.wait();
      recordTx("approve_tusd8_vault", approveTx, approveReceipt);
    }

    const depositTx = await vault.deposit(depositAmount);
    const depositReceipt = await depositTx.wait();
    recordTx(
      `deposit_${ethers.formatUnits(depositAmount, 6)}_tUSD8`,
      depositTx,
      depositReceipt
    );
  } else if (ownerTusd8Bal === 0n && currentVaultBal === 0n) {
    console.warn("  WARNING: Deployer holds 0 tUSD8. Claim tUSD8 from https://faucet.qday.info/en and deposit via UI.");
  }

  // 5. Configure active Scoped Session Policy for the ephemeral agent key
  console.log(`\n[4/5] Configuring live scoped SessionPolicy on WardGateVault...`);
  const latestBlock = await provider.getBlock("latest");
  const expiresAt = BigInt(latestBlock.timestamp) + 86400n * 30n; // +30 days
  const cooldownSeconds = 15n;
  const minReputationScore = 70;
  const maxPerTx = ethers.parseUnits("5", 6);   // 5.00 tUSD8
  const dailyCap = ethers.parseUnits("20", 6);  // 20.00 tUSD8

  const sessionTx = await vault.configureSession(
    agentWallet.address,
    expiresAt,
    cooldownSeconds,
    minReputationScore,
    maxPerTx,
    dailyCap
  );
  const sessionReceipt = await sessionTx.wait();
  recordTx("configure_agent_session", sessionTx, sessionReceipt);

  // 6. Verify final live state & persist summary into deployments/aevum-44005.json
  console.log(`\n[5/5] Verifying final live on-chain state...`);
  const [finalVaultBal, finalAvailBal, trustedScoreFinal, untrustedScoreFinal, sessionStatus] =
    await Promise.all([
      vault.vaultBalance(),
      vault.availableBalance(),
      registry.getReputationScore(trustedMerchant),
      registry.getReputationScore(untrustedMerchant),
      vault.getSessionStatus(agentWallet.address),
    ]);

  console.log(`  Vault Total tUSD8      : ${ethers.formatUnits(finalVaultBal, 6)} tUSD8`);
  console.log(`  Vault Available tUSD8  : ${ethers.formatUnits(finalAvailBal, 6)} tUSD8`);
  console.log(`  Trusted Score          : ${trustedScoreFinal}/100`);
  console.log(`  Untrusted Score        : ${untrustedScoreFinal}/100`);
  console.log(`  Session Active         : ${sessionStatus.activeNow}`);
  console.log(`  Session Remaining Cap  : ${ethers.formatUnits(sessionStatus.remainingToday, 6)} tUSD8`);

  if (fs.existsSync(DEPLOYMENT_FILE)) {
    const manifest = JSON.parse(fs.readFileSync(DEPLOYMENT_FILE, "utf8"));
    manifest.bootstrap = {
      completedAt: new Date().toISOString(),
      agentSessionAddress: agentWallet.address,
      trustedMerchantAddress: trustedMerchant,
      trustedMerchantScore: Number(trustedScoreFinal),
      untrustedMerchantAddress: untrustedMerchant,
      untrustedMerchantScore: Number(untrustedScoreFinal),
      attackerAddress,
      initialPolicy: {
        maxPerTx: "5.00 tUSD8",
        dailyCap: "20.00 tUSD8",
        cooldownSeconds: Number(cooldownSeconds),
        minReputationScore,
        expiresAt: Number(expiresAt),
      },
      vaultBalance: `${ethers.formatUnits(finalVaultBal, 6)} tUSD8`,
      transactions: txRecords,
    };
    fs.writeFileSync(DEPLOYMENT_FILE, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }

  console.log("\n=== Live Bootstrap Complete ===");
}

main().catch((err) => {
  console.error("Bootstrap failed:", err);
  process.exit(1);
});
