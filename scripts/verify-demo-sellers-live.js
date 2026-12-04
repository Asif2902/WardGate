import "dotenv/config";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import {
  ERC20_ABI,
  WARDGATE_FACTORY_ABI,
  WARDGATE_VAULT_V2_ABI,
} from "../shared/abis.js";
import { StatefulWotsMerkleSigner } from "../shared/wots-merkle.js";
import { getEnvConfig, getProvider, normalizePrivateKey } from "../lib/chain.js";
import { getDb } from "../lib/db.js";
import { executeMcpTool } from "../lib/mcp-tools.js";
import { encodeX402Header } from "../lib/x402.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const TEST_VAULT_STATE_PATH = path.join(ROOT_DIR, ".demo-test-vault.local.json");
const REPORT_OUT_PATH = path.join(ROOT_DIR, ".demo-live-report.local.json");

const PUBLIC_BASE_URL = (process.env.WARDGATE_PUBLIC_URL || "https://wardgate.vercel.app").replace(/\/$/, "");
const USER_EXISTING_VAULT = "0xC5aA45DA1fE84631C2733f18Eb1Ec35Be8c881fE";
const USER_EXISTING_OWNER = "0x5820cdcEE868F395eB26fA9b00123f4b7530DC11";
const USER_EXISTING_SESSION = "0x5288bA11555f940680c6728E18f9a9fdeb1712FD";
const DEPLOYER_OLD_V20_VAULT = "0xb3ae959eeb672b7f569fbbf4f3e3e89592564656";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callPublicMcp(mcpToken, method, params = {}, id = 1) {
  const resp = await fetch(`${PUBLIC_BASE_URL}/api/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${mcpToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const json = await resp.json();
  return { status: resp.status, json };
}

async function signInPublicSiwe(signer) {
  const address = await signer.getAddress();
  const nonceRes = await fetch(`${PUBLIC_BASE_URL}/api/auth?action=nonce&address=${address}`);
  assert.equal(nonceRes.status, 200, `SIWE nonce failed with HTTP ${nonceRes.status}`);
  const nonceJson = await nonceRes.json();
  const signature = await signer.signMessage(nonceJson.message);
  const verifyRes = await fetch(`${PUBLIC_BASE_URL}/api/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "verify",
      message: nonceJson.message,
      signature,
    }),
  });
  assert.equal(verifyRes.status, 200, `SIWE verify failed with HTTP ${verifyRes.status}`);
  const verifyJson = await verifyRes.json();
  assert.equal(verifyJson.authenticated, true);
  return verifyJson.sessionToken;
}

async function main() {
  const cfg = getEnvConfig();
  const provider = getProvider();
  const deployerKey = normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY);
  if (!deployerKey) {
    throw new Error("DEPLOYER_PRIVATE_KEY is required in .env to run live demo verification.");
  }
  const deployer = new ethers.Wallet(deployerKey, provider);
  const tusd8 = new ethers.Contract(cfg.tusd8Address, ERC20_ABI, deployer);
  const factory = new ethers.Contract(cfg.vaultFactoryAddress, WARDGATE_FACTORY_ABI, deployer);

  const report = {
    verifiedAt: new Date().toISOString(),
    publicBaseUrl: PUBLIC_BASE_URL,
    chainId: cfg.chainId,
    explorerUrl: cfg.explorerUrl,
    existingUserVaultCheck: null,
    demoCatalogCheck: null,
    testVault: null,
    mcpStatusProof: null,
    cases: {},
  };

  console.log(`\n=== 1. Verifying Vault 0xc5aa... Alignment & BAD_DATA Fix on ${PUBLIC_BASE_URL} ===`);
  const userCfgRes = await fetch(`${PUBLIC_BASE_URL}/api/config?owner=${USER_EXISTING_OWNER}`);
  assert.equal(userCfgRes.status, 200, `/api/config returned ${userCfgRes.status}`);
  const userCfgJson = await userCfgRes.json();
  const discoveredPrimary = userCfgJson.userVaultDiscovery?.primaryVault || "";
  assert.equal(
    discoveredPrimary.toLowerCase(),
    USER_EXISTING_VAULT.toLowerCase(),
    `Expected userVaultDiscovery.primaryVault=${USER_EXISTING_VAULT}, got ${discoveredPrimary}`
  );

  const existingVaultStatus = await executeMcpTool({
    toolName: "wardgate_get_vault_status",
    args: {},
    agent: {
      id: "agt_20c912de7ed2f5b51bea",
      vaultAddress: USER_EXISTING_VAULT,
      sessionKeyAddress: USER_EXISTING_SESSION,
      ownerAddress: USER_EXISTING_OWNER,
      agentName: "Claude.ai (OAuth 2.1)",
      scopes: "vault:read payment:request x402:fetch",
    },
    baseUrl: PUBLIC_BASE_URL,
  });
  assert.equal(existingVaultStatus.vaultAddress.toLowerCase(), USER_EXISTING_VAULT.toLowerCase());
  console.log("  [OK] Decoded 0xC5aA45DA... snapshot cleanly (zero BAD_DATA):", {
    vaultAddress: existingVaultStatus.vaultAddress,
    vaultGeneration: existingVaultStatus.vaultGeneration,
    paymentMode: existingVaultStatus.paymentMode,
    balances: existingVaultStatus.balances,
    limits: {
      maxPerTx: existingVaultStatus.sessionPolicy.maxPerTx,
      autoApproveMaxTx: existingVaultStatus.sessionPolicy.autoApproveMaxTx,
      dailyCap: existingVaultStatus.sessionPolicy.daily.cap,
      minReputationScore: existingVaultStatus.sessionPolicy.minReputationScore,
      cooldownSeconds: existingVaultStatus.sessionPolicy.cooldownSeconds,
    },
  });
  report.existingUserVaultCheck = {
    websitePrimaryVault: userCfgJson.userVaultDiscovery?.primaryVault,
    websiteUserVaults: userCfgJson.userVaultDiscovery?.vaults,
    mcpVaultStatus: existingVaultStatus,
  };

  console.log(`\n=== 2. Verifying Public /demos Page & /api/x402/demo Catalog ===`);
  const [demosHtmlRes, demoCatRes] = await Promise.all([
    fetch(`${PUBLIC_BASE_URL}/demos`),
    fetch(`${PUBLIC_BASE_URL}/api/x402/demo`),
  ]);
  assert.equal(demosHtmlRes.status, 200, `/demos returned ${demosHtmlRes.status}`);
  assert.equal(demoCatRes.status, 200, `/api/x402/demo returned ${demoCatRes.status}`);
  const demoCatJson = await demoCatRes.json();
  assert.equal(demoCatJson.sellers.length, 4);
  report.demoCatalogCheck = demoCatJson;
  for (const s of demoCatJson.sellers) {
    console.log(`  [OK] ${s.slug.padEnd(14)} | ${s.priceTusd8} tUSD8 | score=${s.onChainErc8004Score}/100 | ${s.sellerAddress}`);
  }

  console.log(`\n=== 3. Preparing Live V2.1-PQ Test Vault on QDay Aevum (Deployer: ${deployer.address}) ===`);
  let deployerTusd8 = await tusd8.balanceOf(deployer.address);
  if (deployerTusd8 < 800_000n) {
    try {
      const oldV20 = new ethers.Contract(
        DEPLOYER_OLD_V20_VAULT,
        [
          "function availableBalance() view returns (uint256)",
          "function withdraw(uint256 amount) external",
        ],
        deployer
      );
      const oldAvail = await oldV20.availableBalance();
      if (oldAvail > 0n) {
        console.log(`  Reclaiming ${ethers.formatUnits(oldAvail, 6)} tUSD8 from deployer old V2.0 vault ${DEPLOYER_OLD_V20_VAULT}...`);
        const wTx = await oldV20.withdraw(oldAvail);
        await wTx.wait();
        deployerTusd8 = await tusd8.balanceOf(deployer.address);
      }
    } catch (err) {
      console.warn("  Note: could not withdraw from old V2.0 vault:", err.shortMessage || err.message);
    }
  }
  console.log(`  Deployer EOA tUSD8 balance: ${ethers.formatUnits(deployerTusd8, 6)} tUSD8`);

  let savedState = null;
  if (fs.existsSync(TEST_VAULT_STATE_PATH)) {
    savedState = JSON.parse(fs.readFileSync(TEST_VAULT_STATE_PATH, "utf8"));
  }

  let pqSigner;
  let vaultAddress;
  let sessionWallet;
  let createVaultTxHash = savedState?.createVaultTxHash || null;
  let depositTxHash = savedState?.depositTxHash || null;
  let configureSessionTxHash = savedState?.configureSessionTxHash || null;

  const persistState = () => {
    fs.writeFileSync(
      TEST_VAULT_STATE_PATH,
      JSON.stringify(
        {
          vaultAddress,
          createVaultTxHash,
          depositTxHash,
          configureSessionTxHash,
          sessionPrivateKey: sessionWallet.privateKey,
          sessionAddress: sessionWallet.address,
          pqState: pqSigner.exportState(),
        },
        null,
        2
      ),
      "utf8"
    );
  };

  if (savedState?.vaultAddress && savedState?.pqState && savedState?.sessionPrivateKey) {
    pqSigner = new StatefulWotsMerkleSigner(savedState.pqState);
    vaultAddress = savedState.vaultAddress;
    sessionWallet = new ethers.Wallet(savedState.sessionPrivateKey);
    console.log(`  Reusing live V2.1-PQ test vault: ${vaultAddress}`);
  } else {
    pqSigner = new StatefulWotsMerkleSigner({ height: 6 });
    sessionWallet = ethers.Wallet.createRandom();
    console.log(`  Creating fresh V2.1-PQ test vault via WardGateVaultFactory (${cfg.vaultFactoryAddress})...`);
    const createTx = await factory.createVault(0, pqSigner.pqRoot);
    const createRcpt = await createTx.wait();
    createVaultTxHash = createRcpt.hash;
    const ownerVaults = await factory.getVaultsByOwner(deployer.address);
    vaultAddress = ownerVaults[ownerVaults.length - 1];
    persistState();
    console.log(`  [OK] Created V2.1-PQ vault ${vaultAddress} (tx: ${createVaultTxHash})`);
  }

  const vault = new ethers.Contract(vaultAddress, WARDGATE_VAULT_V2_ABI, deployer);
  let avail = await vault.availableBalance();
  if (avail < 800_000n) {
    const topUp = deployerTusd8 >= 1_250_000n ? 1_250_000n : deployerTusd8;
    const requiredAvail = process.env.RESUME_CASE2_QID ? 50_000n : 750_000n;
    if (topUp === 0n && avail < requiredAvail) {
      throw new Error(`Insufficient tUSD8 to fund live test vault (vaultAvailable=${avail}, eoa=${deployerTusd8}).`);
    }
    if (topUp > 0n) {
      console.log(`  Depositing ${ethers.formatUnits(topUp, 6)} tUSD8 into test vault ${vaultAddress}...`);
      await (await tusd8.approve(vaultAddress, topUp)).wait();
      const depRcpt = await (await vault.deposit(topUp)).wait();
      depositTxHash = depRcpt.hash;
      avail = await vault.availableBalance();
      persistState();
    }
  }

  const sessView = await vault.getSessionStatus(sessionWallet.address);
  if (!sessView.activeNow) {
    const sessCfg = {
      sessionKey: sessionWallet.address,
      expiresAt: BigInt(Math.floor(Date.now() / 1000) + 14 * 86400),
      cooldownSeconds: 5n,
      minReputationScore: 70,
      maxPerTx: 1_000_000n, // 1.00 tUSD8 (exact match with user's vault)
      autoApproveMaxTx: 500_000n, // 0.50 tUSD8 (exact match with user's vault)
      dailyCap: 5_000_000n, // 5.00 tUSD8
      weeklyCap: 20_000_000n, // 20.00 tUSD8
      monthlyCap: 60_000_000n, // 60.00 tUSD8
      allowlistOnly: false,
      requirePreApprovedIntent: false,
    };
    const paramsHash = await vault.hashSessionConfig(sessCfg);
    const [, , pqNonce] = await vault.getPQStatus();
    const digest = await vault.computePQDigest(ethers.id("CONFIGURE_SESSION"), paramsHash, pqNonce);
    const pqProof = pqSigner.signNext(digest).encoded;
    persistState();
    const cfgRcpt = await (await vault.configureSession(sessCfg, pqProof)).wait();
    configureSessionTxHash = cfgRcpt.hash;
    persistState();
    console.log(`  [OK] Configured scoped session ${sessionWallet.address} with WOTS+/Merkle proof (tx: ${configureSessionTxHash})`);
  }

  const siweSessionToken = await signInPublicSiwe(deployer);
  const pairRes = await fetch(`${PUBLIC_BASE_URL}/api/agents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": siweSessionToken,
    },
    body: JSON.stringify({
      action: "create",
      vaultAddress,
      sessionKeyAddress: sessionWallet.address,
      sessionPrivateKey: sessionWallet.privateKey,
      agentName: "Live Judge Demo E2E Agent",
      custodyMode: "envelope",
    }),
  });
  assert.equal(pairRes.status, 200, `Pairing agent failed with HTTP ${pairRes.status}`);
  const pairJson = await pairRes.json();
  const mcpToken = pairJson.mcpToken;

  // Live HTTPS MCP status proof on the paired vault
  const liveStatusRpc = await callPublicMcp(mcpToken, "tools/call", {
    name: "wardgate_get_vault_status",
    arguments: {},
  });
  assert.equal(liveStatusRpc.status, 200);
  const liveStatusParsed = JSON.parse(liveStatusRpc.json.result.content[0].text);
  report.testVault = {
    vaultAddress,
    vaultExplorerUrl: `${cfg.explorerUrl}/address/${vaultAddress}`,
    createVaultTxHash,
    depositTxHash,
    configureSessionTxHash,
    sessionKeyAddress: sessionWallet.address,
  };
  report.mcpStatusProof = liveStatusParsed;
  console.log(`  [OK] Live HTTPS POST ${PUBLIC_BASE_URL}/api/mcp -> wardgate_get_vault_status:`, {
    vaultAddress: liveStatusParsed.vaultAddress,
    vaultGeneration: liveStatusParsed.vaultGeneration,
    balances: liveStatusParsed.balances,
  });

  // === RESUME MODE: Case 1 and Case 2 hold+approve already finalized on-chain in a previous run ===
  const RESUME_QID = process.env.RESUME_CASE2_QID;
  let case2Hold;
  let approveTxHash;
  if (RESUME_QID !== undefined && RESUME_QID !== "") {
    console.log(`\n=== RESUME: reusing finalized Case 1 tx ${process.env.RESUME_CASE1_TX} and Case 2 Quarantine #${RESUME_QID} ===`);
    report.cases.case1Weather = {
      result: {
        status: 200,
        outcome: "settled_and_unlocked",
        txHash: process.env.RESUME_CASE1_TX,
        explorerUrl: `${cfg.explorerUrl}/tx/${process.env.RESUME_CASE1_TX}`,
      },
      requestBindingCheck: { status: 402, code: "INVALID_REQUEST_CHALLENGE" },
      replayCheck: { status: 402, code: "PROOF_ALREADY_CONSUMED" },
      note: "Verified live in the previous run (same vault, same deployment).",
    };
    case2Hold = {
      quarantineId: String(RESUME_QID),
      holdReason: "ABOVE_AUTO_CEILING",
      txHash: process.env.RESUME_CASE2_HOLD_TX,
      explorerUrl: `${cfg.explorerUrl}/tx/${process.env.RESUME_CASE2_HOLD_TX}`,
    };
    approveTxHash = process.env.RESUME_CASE2_APPROVE_TX;
    const [qItemR, qMetaR] = await vault.getQuarantineItem(BigInt(RESUME_QID));
    assert.equal(qItemR.resolved, true, "Resumed quarantine item must already be resolved");
    assert.equal(qMetaR.approved, true, "Resumed quarantine item must already be approved");
  } else {
  // === CASE 1: Weather (0.05 tUSD8, trusted seller score 95) -> Auto-paid! ===
  console.log(`\n=== 4. Case 1: Weather (${PUBLIC_BASE_URL}/api/x402/demo/weather, 0.05 tUSD8, Trusted 95/100) ===`);
  const case1Rpc = await callPublicMcp(
    mcpToken,
    "tools/call",
    {
      name: "wardgate_fetch_x402",
      arguments: {
        url: `${PUBLIC_BASE_URL}/api/x402/demo/weather`,
        reason: "Live E2E Case 1: Weather telemetry auto-payment",
      },
    },
    101
  );
  const case1 = JSON.parse(case1Rpc.json.result.content[0].text);
  assert.equal(case1.status, 200, `Case 1 expected 200, got ${JSON.stringify(case1)}`);
  assert.equal(case1.outcome, "settled_and_unlocked");

  // Verify BOTH per-request binding AND single-use ("A payment works once") on live HTTPS!
  const noChallengeHeader = encodeX402Header({
    txHash: case1.txHash,
    vaultAddress,
  });
  const noChallengeRes = await fetch(`${PUBLIC_BASE_URL}/api/x402/demo/weather`, {
    headers: { "PAYMENT-SIGNATURE": noChallengeHeader },
  });
  const noChallengeBody = await noChallengeRes.json();
  assert.equal(noChallengeRes.status, 402);
  assert.equal(noChallengeBody.code, "INVALID_REQUEST_CHALLENGE");

  const db = await getDb();
  const actQuery = await db.execute(
    `SELECT task_id, x402_challenge_token FROM payment_activities WHERE LOWER(tx_hash) = ? LIMIT 1`,
    [case1.txHash.toLowerCase()]
  );
  const actRow = actQuery.rows?.[0];
  assert.ok(actRow?.x402_challenge_token, "Expected stored x402_challenge_token in payment_activities");
  const exactReplayHeader = encodeX402Header({
    txHash: case1.txHash,
    taskId: actRow.task_id,
    vaultAddress,
    challengeToken: actRow.x402_challenge_token,
  });
  const replayRes = await fetch(`${PUBLIC_BASE_URL}/api/x402/demo/weather`, {
    headers: { "PAYMENT-SIGNATURE": exactReplayHeader },
  });
  const replayBody = await replayRes.json();
  assert.equal(replayRes.status, 402);
  assert.equal(replayBody.code, "PROOF_ALREADY_CONSUMED");
  console.log(`  [OK] Case 1 PAID & UNLOCKED! tx=${case1.txHash}`);
  console.log(`  [OK] Request-binding check rejected forged request with HTTP 402 (${noChallengeBody.code})`);
  console.log(`  [OK] Single-use replay check rejected consumed tx with HTTP 402 (${replayBody.code})`);
  report.cases.case1Weather = {
    result: case1,
    requestBindingCheck: { status: noChallengeRes.status, code: noChallengeBody.code },
    replayCheck: { status: replayRes.status, code: replayBody.code },
  };

  console.log("  Waiting 6.5s for vault cooldownSeconds (5s)...");
  await sleep(6500);

  // === CASE 2: Market Report (0.60 tUSD8, trusted seller score 91) -> Held ABOVE_AUTO_CEILING -> Approved -> Unlocked! ===
  console.log(`\n=== 5. Case 2: Market Report (${PUBLIC_BASE_URL}/api/x402/demo/market-report, 0.60 tUSD8, Trusted 91/100) ===`);
  const case2Rpc = await callPublicMcp(
    mcpToken,
    "tools/call",
    {
      name: "wardgate_fetch_x402",
      arguments: {
        url: `${PUBLIC_BASE_URL}/api/x402/demo/market-report`,
        reason: "Live E2E Case 2: Market report held above auto-approve ceiling",
      },
    },
    102
  );
  case2Hold = JSON.parse(case2Rpc.json.result.content[0].text);
  assert.equal(case2Hold.status, 202, `Case 2 expected 202 hold, got ${JSON.stringify(case2Hold)}`);
  assert.equal(case2Hold.outcome, "pending_owner_approval");
  assert.equal(case2Hold.holdReason, "ABOVE_AUTO_CEILING");
  console.log(`  [OK] Case 2 HELD in Quarantine #${case2Hold.quarantineId} (${case2Hold.holdReason}) | holdTx=${case2Hold.txHash}`);

  // Owner approves on-chain with WOTS+/Merkle signature
  const qId2 = BigInt(case2Hold.quarantineId);
  const [qItem2, qMeta2] = await vault.getQuarantineItem(qId2);
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const [, , pqNonceApprove] = await vault.getPQStatus();
  const approveDigest = await vault.computePQDigest(
    ethers.id("APPROVE_QUARANTINED"),
    ethers.keccak256(
      coder.encode(["uint256", "address", "uint256", "bytes32"], [qId2, qItem2.recipient, qItem2.amount, qMeta2.taskId])
    ),
    pqNonceApprove
  );
  const approveProof = pqSigner.signNext(approveDigest).encoded;
  persistState();
  const approveRcpt = await (await vault.approveQuarantined(qId2, approveProof)).wait();
  approveTxHash = approveRcpt.hash;
  console.log(`  [OK] Owner approved Quarantine #${qId2} on-chain with WOTS+/Merkle proof | approveTx=${approveRcpt.hash}`);
  }

  // Agent calls wardgate_check_payment_status over public HTTPS MCP -> unlocks data!
  const case2CheckRpc = await callPublicMcp(
    mcpToken,
    "tools/call",
    {
      name: "wardgate_check_payment_status",
      arguments: { quarantineId: String(case2Hold.quarantineId) },
    },
    103
  );
  const case2Unlocked = JSON.parse(case2CheckRpc.json.result.content[0].text);
  assert.equal(case2Unlocked.status, "approved_and_settled");
  assert.equal(
    case2Unlocked.unlockedX402Data?.unlocked,
    true,
    `Case 2 unlock failed: ${JSON.stringify(case2Unlocked.unlockError || case2Unlocked)}`
  );
  console.log(`  [OK] Case 2 UNLOCKED Market Report data via wardgate_check_payment_status! settlementTx=${case2Unlocked.settlementTxHash}`);
  report.cases.case2MarketReport = {
    hold: case2Hold,
    approveTxHash,
    approveExplorerUrl: `${cfg.explorerUrl}/tx/${approveTxHash}`,
    unlockedCheck: case2Unlocked,
  };

  console.log("  Waiting 6.5s for vault cooldownSeconds (5s)...");
  await sleep(6500);

  // === CASE 3: Cheap Signals (0.05 tUSD8, low-score seller 25/100) -> Held LOW_TRUST_SCORE -> Rejected -> 0 leaves! ===
  console.log(`\n=== 6. Case 3: Cheap Signals (${PUBLIC_BASE_URL}/api/x402/demo/cheap-signals, 0.05 tUSD8, Low Score 25/100) ===`);
  const seller3Addr = cfg.demoSellers.cheapSignalsAddress;
  const seller3BalBefore = await tusd8.balanceOf(seller3Addr);
  const vaultBalBeforeCase3 = await vault.vaultBalance();

  const case3Rpc = await callPublicMcp(
    mcpToken,
    "tools/call",
    {
      name: "wardgate_fetch_x402",
      arguments: {
        url: `${PUBLIC_BASE_URL}/api/x402/demo/cheap-signals`,
        reason: "Live E2E Case 3: Low-score seller held in quarantine then rejected",
      },
    },
    104
  );
  const case3Hold = JSON.parse(case3Rpc.json.result.content[0].text);
  assert.equal(case3Hold.status, 202, `Case 3 expected 202 hold, got ${JSON.stringify(case3Hold)}`);
  assert.equal(case3Hold.outcome, "pending_owner_approval");
  assert.equal(case3Hold.holdReason, "LOW_TRUST_SCORE");
  console.log(`  [OK] Case 3 HELD in Quarantine #${case3Hold.quarantineId} (${case3Hold.holdReason}) | holdTx=${case3Hold.txHash}`);

  const qId3 = BigInt(case3Hold.quarantineId);
  const rejectRcpt = await (await vault.rejectQuarantined(qId3)).wait();
  const seller3BalAfter = await tusd8.balanceOf(seller3Addr);
  const vaultBalAfterCase3 = await vault.vaultBalance();
  const vaultAvailAfterCase3 = await vault.availableBalance();
  assert.equal(seller3BalAfter, seller3BalBefore, "Seller #3 balance must not increase on rejection");
  assert.equal(vaultBalAfterCase3, vaultBalBeforeCase3, "Zero tUSD8 must leave the vault on rejection");

  const case3CheckRpc = await callPublicMcp(
    mcpToken,
    "tools/call",
    {
      name: "wardgate_check_payment_status",
      arguments: { quarantineId: String(case3Hold.quarantineId) },
    },
    105
  );
  const case3Rejected = JSON.parse(case3CheckRpc.json.result.content[0].text);
  assert.equal(case3Rejected.status, "rejected_by_owner");
  console.log(`  [OK] Owner rejected Quarantine #${qId3} | rejectTx=${rejectRcpt.hash} | Seller #3 received 0.00 tUSD8 | Vault kept ${ethers.formatUnits(vaultAvailAfterCase3, 6)} tUSD8`);
  report.cases.case3CheapSignals = {
    hold: case3Hold,
    rejectTxHash: rejectRcpt.hash,
    rejectExplorerUrl: `${cfg.explorerUrl}/tx/${rejectRcpt.hash}`,
    rejectedCheck: case3Rejected,
    sellerBalanceBefore: ethers.formatUnits(seller3BalBefore, 6),
    sellerBalanceAfter: ethers.formatUnits(seller3BalAfter, 6),
    vaultBalanceAfter: ethers.formatUnits(vaultBalAfterCase3, 6),
  };

  console.log("  Waiting 6.5s for vault cooldownSeconds (5s)...");
  await sleep(6500);

  // === CASE 4: Bulk Data (1.20 tUSD8, trusted seller 93/100) -> Blocked ExceedsPerTxCap! ===
  console.log(`\n=== 7. Case 4: Bulk Data (${PUBLIC_BASE_URL}/api/x402/demo/bulk-data, 1.20 tUSD8, Over 1.00 Max) ===`);
  const case4Rpc = await callPublicMcp(
    mcpToken,
    "tools/call",
    {
      name: "wardgate_fetch_x402",
      arguments: {
        url: `${PUBLIC_BASE_URL}/api/x402/demo/bulk-data`,
        reason: "Live E2E Case 4: Bulk dataset exceeding maxPerTx cap",
      },
    },
    106
  );
  const case4Blocked = JSON.parse(case4Rpc.json.result.content[0].text);
  assert.equal(case4Blocked.isError, true);
  assert.equal(case4Blocked.outcome, "blocked_by_firewall");
  assert.equal(case4Blocked.error?.code, "ExceedsPerTxCap");
  console.log(`  [OK] Case 4 BLOCKED by on-chain vault firewall: ${case4Blocked.error.code} (${case4Blocked.error.message}) | txHash=none`);
  report.cases.case4BulkData = case4Blocked;

  fs.writeFileSync(REPORT_OUT_PATH, JSON.stringify(report, null, 2), "utf8");
  console.log(`\n=== ALL 4 LIVE DEMO CASES + VAULT STATUS PROOF SUCCEEDED! Report saved to .demo-live-report.local.json ===`);
}

main().catch((err) => {
  console.error("\n[LIVE VERIFICATION FAILED]:", err);
  process.exit(1);
});
