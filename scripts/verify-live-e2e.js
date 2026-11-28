import "dotenv/config";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { createWardGateServer } from "../server/dev-server.js";
import { ERC20_ABI, WARDGATE_VAULT_ABI } from "../shared/abis.js";
import { computeIntentHash, explorerTxUrl, getEnvConfig } from "../lib/chain.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const REPORT_FILE = path.join(ROOT_DIR, "deployments", "live-verification-44005.json");

function normalizeKey(raw) {
  const trimmed = (raw || "").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) return null;
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitCooldownIfAny(vault, agentAddress) {
  const status = await vault.getSessionStatus(agentAddress);
  const rem = Number(status.cooldownRemaining);
  if (rem > 0) {
    console.log(`  (Waiting ${rem + 2}s for active on-chain cooldown window to clear...)`);
    await sleep((rem + 2) * 1000);
  }
}

async function main() {
  const cfg = getEnvConfig();
  const ownerKey = normalizeKey(process.env.DEPLOYER_PRIVATE_KEY);
  if (!ownerKey) throw new Error("DEPLOYER_PRIVATE_KEY missing in .env");

  const provider = new ethers.JsonRpcProvider(cfg.rpcUrl, cfg.chainId, { staticNetwork: true });
  const owner = new ethers.Wallet(ownerKey, provider);
  const vault = new ethers.Contract(cfg.vaultAddress, WARDGATE_VAULT_ABI, owner);
  const tusd8 = new ethers.Contract(cfg.tusd8Address, ERC20_ABI, provider);

  const server = createWardGateServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const results = {
    verifiedAt: new Date().toISOString(),
    network: "QDay Aevum Testnet",
    chainId: cfg.chainId,
    vaultAddress: cfg.vaultAddress,
    registryAddress: cfg.registryAddress,
    agentSessionAddress: cfg.agentSessionAddress,
    flows: {},
  };

  async function callAgent(payload) {
    const r = await fetch(`${baseUrl}/api/agent/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return r.json();
  }

  async function approveTask(label, recipient, amountUnits) {
    const taskId = ethers.id(label);
    const intentHash = computeIntentHash(taskId, recipient, amountUnits);
    const tx = await vault.approveIntent(intentHash);
    const receipt = await tx.wait();
    return {
      taskId,
      intentHash,
      approveTxHash: tx.hash,
      approveExplorer: explorerTxUrl(tx.hash),
      blockNumber: receipt.blockNumber,
    };
  }

  try {
    console.log("=== WardGate Live E2E Verification on QDay Aevum (44005) ===");
    console.log(`Local Server  : ${baseUrl}`);
    console.log(`WardGateVault : ${cfg.vaultAddress}`);
    console.log(`Agent Session : ${cfg.agentSessionAddress}`);

    // Ensure session is active before starting
    const initStatus = await vault.getSessionStatus(cfg.agentSessionAddress);
    if (!initStatus.activeNow) {
      const blk = await provider.getBlock("latest");
      const tx = await vault.configureSession(
        cfg.agentSessionAddress,
        BigInt(blk.timestamp) + 86400n * 30n,
        15n,
        70,
        ethers.parseUnits("5", 6),
        ethers.parseUnits("20", 6)
      );
      await tx.wait();
    }

    await waitCooldownIfAny(vault, cfg.agentSessionAddress);

    // ---------------------------------------------------------
    // FLOW 1: Trusted x402 End-to-End (HTTP 402 -> Settle -> HTTP 200)
    // ---------------------------------------------------------
    console.log("\n[Flow 1/5] Live Trusted x402 Paid API Request (402 -> PaymentExecuted -> 200 OK)...");
    const trustedBefore = await tusd8.balanceOf(cfg.trustedMerchantAddress);
    const f1Approve = await approveTask(
      `e2e-trusted-${Date.now()}`,
      cfg.trustedMerchantAddress,
      cfg.pricing.trustedUnits
    );
    console.log(`  Owner approveIntent tx : ${f1Approve.approveExplorer}`);

    const f1 = await callAgent({ mode: "trusted_x402", taskId: f1Approve.taskId });
    assert.equal(f1.ok, true, "Trusted x402 flow should succeed");
    assert.equal(f1.outcome, "executed", "Outcome should be executed");
    assert.equal(f1.unlockedPayload?.status, 200, "x402 resource must unlock with HTTP 200");

    const trustedAfter = await tusd8.balanceOf(cfg.trustedMerchantAddress);
    assert.equal(
      trustedAfter - trustedBefore,
      BigInt(cfg.pricing.trustedUnits),
      "Trusted merchant tUSD8 balance must increase by exact micro-payment"
    );
    console.log(`  Agent PaymentExecuted  : ${f1.explorerUrl} (block #${f1.blockNumber})`);
    console.log(`  Unlocked Live Block    : #${f1.unlockedPayload.liveData.latestBlockNumber}`);

    results.flows.trustedX402 = {
      approveIntentTx: f1Approve.approveExplorer,
      paymentExecutedTx: f1.explorerUrl,
      blockNumber: f1.blockNumber,
      httpChallengeStatus: f1.trace[0].httpStatus,
      httpUnlockStatus: f1.unlockedPayload.status,
      paidAmount: `${cfg.pricing.trustedFormatted} tUSD8`,
    };

    // ---------------------------------------------------------
    // FLOW 2: Velocity Circuit Breaker (Immediate Retry -> CooldownActive)
    // ---------------------------------------------------------
    console.log("\n[Flow 2/5] Live Velocity Circuit Breaker (CooldownActive On-Chain Revert)...");
    const f2 = await callAgent({
      mode: "velocity_test",
      taskId: ethers.id(`e2e-velocity-${Date.now()}`),
      recipient: cfg.trustedMerchantAddress,
      amountUnits: cfg.pricing.trustedUnits,
    });
    assert.equal(f2.outcome, "reverted", "Rapid retry inside cooldown must revert");
    assert.equal(f2.error?.code, "CooldownActive", `Expected CooldownActive, got ${f2.error?.code}`);
    assert.ok(f2.revertedTx?.txHash, "Expected live reverted tx hash on QDay Aevum");
    console.log(`  Blocked (${f2.error.code}) : ${f2.revertedTx.explorerUrl} — ${f2.error.detail}`);

    results.flows.velocityCircuitBreaker = {
      errorCode: f2.error.code,
      detail: f2.error.detail,
      revertedTx: f2.revertedTx.explorerUrl,
      blockNumber: f2.revertedTx.blockNumber,
    };

    await waitCooldownIfAny(vault, cfg.agentSessionAddress);

    // ---------------------------------------------------------
    // FLOW 3: Indirect Prompt-Injection Defense (Recipient Hijack & 10x Inflation)
    // ---------------------------------------------------------
    console.log("\n[Flow 3/5] Live Prompt-Injection Defense (IntentMismatch On-Chain Reverts)...");
    const attackerBefore = await tusd8.balanceOf(cfg.attackerAddress);
    const f3Approve = await approveTask(
      `e2e-inject-${Date.now()}`,
      cfg.trustedMerchantAddress,
      cfg.pricing.trustedUnits
    );
    console.log(`  Owner approveIntent tx : ${f3Approve.approveExplorer}`);

    const f3Hijack = await callAgent({
      mode: "prompt_injection",
      attackType: "hijack_recipient",
      taskId: f3Approve.taskId,
      approvedAmountUnits: cfg.pricing.trustedUnits,
    });
    assert.equal(f3Hijack.blocked, true, "Recipient hijack must be blocked");
    assert.equal(f3Hijack.error?.code, "IntentMismatch", "Recipient hijack must revert with IntentMismatch");
    assert.ok(f3Hijack.revertedTx?.txHash, "Expected live reverted tx hash for recipient hijack");
    console.log(`  Recipient Hijack Blocked: ${f3Hijack.revertedTx.explorerUrl}`);

    const f3Inflate = await callAgent({
      mode: "prompt_injection",
      attackType: "inflate_amount",
      taskId: f3Approve.taskId,
      approvedAmountUnits: cfg.pricing.trustedUnits,
    });
    assert.equal(f3Inflate.blocked, true, "Amount inflation must be blocked");
    assert.equal(f3Inflate.error?.code, "IntentMismatch", "Amount inflation must revert with IntentMismatch");
    assert.ok(f3Inflate.revertedTx?.txHash, "Expected live reverted tx hash for amount inflation");
    console.log(`  Amount Inflation Blocked: ${f3Inflate.revertedTx.explorerUrl}`);

    const attackerAfter = await tusd8.balanceOf(cfg.attackerAddress);
    assert.equal(attackerAfter - attackerBefore, 0n, "Attacker must receive 0 tUSD8");

    results.flows.promptInjectionDefense = {
      legitimateApproveTx: f3Approve.approveExplorer,
      recipientHijackRevertedTx: f3Hijack.revertedTx.explorerUrl,
      recipientHijackError: f3Hijack.error.code,
      amountInflationRevertedTx: f3Inflate.revertedTx.explorerUrl,
      amountInflationError: f3Inflate.error.code,
    };

    // ---------------------------------------------------------
    // FLOW 4: Untrusted x402 -> Quarantine Escrow -> Owner Approve & Owner Reject
    // ---------------------------------------------------------
    console.log("\n[Flow 4/5] Live ERC-8004 Quarantine Escrow (Approve + Unlock & Reject)...");
    await waitCooldownIfAny(vault, cfg.agentSessionAddress);

    const untrustedBefore = await tusd8.balanceOf(cfg.untrustedMerchantAddress);
    const f4aApprove = await approveTask(
      `e2e-untrusted-approve-${Date.now()}`,
      cfg.untrustedMerchantAddress,
      cfg.pricing.untrustedUnits
    );
    const f4a = await callAgent({ mode: "untrusted_x402", taskId: f4aApprove.taskId });
    assert.equal(f4a.outcome, "quarantined", "Untrusted merchant payment must be quarantined");
    assert.equal(f4a.x402BlockedResponse?.status, 402, "x402 endpoint must stay locked while quarantined");
    const qIdApprove = BigInt(f4a.quarantine.qId);
    console.log(`  Quarantined #${qIdApprove} tx      : ${f4a.explorerUrl} (score ${f4a.quarantine.recipientScore}/100)`);

    // Verify zero funds transferred before approval & reservedForQuarantine increased
    assert.equal(await tusd8.balanceOf(cfg.untrustedMerchantAddress), untrustedBefore);
    assert.ok((await vault.reservedForQuarantine()) >= BigInt(cfg.pricing.untrustedUnits));

    // Owner approves Quarantine #qIdApprove
    const ownerApproveQTx = await vault.approveQuarantined(qIdApprove);
    const ownerApproveQRec = await ownerApproveQTx.wait();
    console.log(`  Owner approveQuarantined: ${explorerTxUrl(ownerApproveQTx.hash)} (block #${ownerApproveQRec.blockNumber})`);

    // Verify untrusted x402 endpoint NOW unlocks HTTP 200 OK using the approval txHash!
    const unlockVerify = await callAgent({
      mode: "verify_unlock",
      endpoint: "untrusted",
      txHash: ownerApproveQTx.hash,
      taskId: f4aApprove.taskId,
    });
    assert.equal(unlockVerify.ok, true, "Untrusted x402 must unlock HTTP 200 after owner quarantine approval");
    assert.equal(unlockVerify.httpStatus, 200);
    console.log(`  Post-Approval x402 HTTP : ${unlockVerify.httpStatus} OK (Unlocked!)`);

    // Second untrusted attempt -> Owner Rejects Quarantine -> Funds unlocked back to vault
    const f4bApprove = await approveTask(
      `e2e-untrusted-reject-${Date.now()}`,
      cfg.untrustedMerchantAddress,
      cfg.pricing.untrustedUnits
    );
    const f4b = await callAgent({ mode: "untrusted_x402", taskId: f4bApprove.taskId });
    assert.equal(f4b.outcome, "quarantined");
    const qIdReject = BigInt(f4b.quarantine.qId);
    console.log(`  Quarantined #${qIdReject} tx      : ${f4b.explorerUrl}`);

    const availBeforeReject = await vault.availableBalance();
    const ownerRejectQTx = await vault.rejectQuarantined(qIdReject);
    const ownerRejectQRec = await ownerRejectQTx.wait();
    const availAfterReject = await vault.availableBalance();
    assert.equal(
      availAfterReject - availBeforeReject,
      BigInt(cfg.pricing.untrustedUnits),
      "Rejecting quarantine must restore reserved tUSD8 to availableBalance"
    );
    console.log(`  Owner rejectQuarantined : ${explorerTxUrl(ownerRejectQTx.hash)} (block #${ownerRejectQRec.blockNumber})`);

    results.flows.quarantineEscrow = {
      quarantinedTx1: f4a.explorerUrl,
      approvedQuarantineId: qIdApprove.toString(),
      ownerApproveTx: explorerTxUrl(ownerApproveQTx.hash),
      postApprovalX402Status: unlockVerify.httpStatus,
      quarantinedTx2: f4b.explorerUrl,
      rejectedQuarantineId: qIdReject.toString(),
      ownerRejectTx: explorerTxUrl(ownerRejectQTx.hash),
    };

    // ---------------------------------------------------------
    // FLOW 5: Per-Tx Cap & Emergency Kill-Switch -> Restore Active Ready Session
    // ---------------------------------------------------------
    console.log("\n[Flow 5/5] Live ExceedsPerTxCap & Emergency Kill-Switch (emergencyRevoke)...");
    await waitCooldownIfAny(vault, cfg.agentSessionAddress);

    const overCapRes = await callAgent({
      mode: "direct_payment",
      taskId: ethers.id(`e2e-overcap-${Date.now()}`),
      recipient: cfg.trustedMerchantAddress,
      amountUnits: ethers.parseUnits("6", 6).toString(), // 6 tUSD8 > 5 tUSD8 maxPerTx
    });
    assert.equal(overCapRes.error?.code, "ExceedsPerTxCap");
    console.log(`  ExceedsPerTxCap Blocked : ${overCapRes.revertedTx.explorerUrl}`);

    const killTx = await vault.emergencyRevoke(cfg.agentSessionAddress);
    const killRec = await killTx.wait();
    console.log(`  Emergency Kill-Switch   : ${explorerTxUrl(killTx.hash)} (block #${killRec.blockNumber})`);

    const afterKill = await callAgent({
      mode: "direct_payment",
      taskId: ethers.id(`e2e-afterkill-${Date.now()}`),
      recipient: cfg.trustedMerchantAddress,
      amountUnits: cfg.pricing.trustedUnits,
    });
    assert.equal(afterKill.error?.code, "SessionInactiveOrExpired");
    console.log(`  Post-Kill Blocked       : ${afterKill.revertedTx.explorerUrl} (${afterKill.error.code})`);

    // Restore active session policy so live console stays ready for interactive user actions
    const latestBlk = await provider.getBlock("latest");
    const restoreTx = await vault.configureSession(
      cfg.agentSessionAddress,
      BigInt(latestBlk.timestamp) + 86400n * 30n,
      15n,
      70,
      ethers.parseUnits("5", 6),
      ethers.parseUnits("20", 6)
    );
    const restoreRec = await restoreTx.wait();
    console.log(`  Restored Active Session : ${explorerTxUrl(restoreTx.hash)} (block #${restoreRec.blockNumber})`);

    const finalVaultBal = await vault.vaultBalance();
    const finalAvailBal = await vault.availableBalance();
    const finalAgentGas = await provider.getBalance(cfg.agentSessionAddress);

    results.flows.capAndKillSwitch = {
      exceedsPerTxCapRevertedTx: overCapRes.revertedTx.explorerUrl,
      emergencyRevokeTx: explorerTxUrl(killTx.hash),
      postRevokeRevertedTx: afterKill.revertedTx.explorerUrl,
      restoreSessionTx: explorerTxUrl(restoreTx.hash),
    };
    results.finalState = {
      vaultTotal: `${ethers.formatUnits(finalVaultBal, 6)} tUSD8`,
      vaultAvailable: `${ethers.formatUnits(finalAvailBal, 6)} tUSD8`,
      agentRemainingGas: `${ethers.formatEther(finalAgentGas)} tQDAY`,
    };

    fs.writeFileSync(REPORT_FILE, JSON.stringify(results, null, 2) + "\n", "utf8");
    console.log(`\n=== ALL 5 LIVE ON-CHAIN FIREWALL & x402 FLOWS PASSED ===`);
    console.log(`Final Vault Available : ${results.finalState.vaultAvailable}`);
    console.log(`Agent Remaining Gas   : ${results.finalState.agentRemainingGas}`);
    console.log(`Saved report          : deployments/live-verification-44005.json`);
  } finally {
    server.close();
  }
}

main().catch((err) => {
  console.error("Live E2E verification failed:", err);
  process.exit(1);
});
