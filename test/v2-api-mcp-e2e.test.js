import assert from "node:assert/strict";
import test from "node:test";
import { network } from "hardhat";
import { setCustomProviderForTests } from "../lib/chain.js";
import {
  generateMcpToken,
  unwrapSessionPrivateKey,
  wrapSessionPrivateKey,
} from "../lib/crypto-envelope.js";
import { resetDbForTests } from "../lib/db.js";
import { validateSafeX402Url } from "../lib/ssrf.js";
import { encodeX402Header } from "../lib/x402.js";
import { createWardGateServer } from "../server/dev-server.js";

let server = null;
let baseUrl = "";
let hh = null;
let savedEnv = {};
const OVERRIDDEN_ENV_KEYS = [
  "TURSO_DATABASE_URL",
  "WARDGATE_LOCAL_DB_URL",
  "SERVER_PEPPER",
  "SESSION_COOKIE_SECRET",
  "CHAIN_ID",
  "TUSD8_ADDRESS",
  "REGISTRY_V2_ADDRESS",
  "VAULT_V2_IMPLEMENTATION_ADDRESS",
  "VAULT_FACTORY_ADDRESS",
  "TRUSTED_MERCHANT_ADDRESS",
  "UNTRUSTED_MERCHANT_ADDRESS",
  "ATTACKER_ADDRESS",
  "RELAYER_PRIVATE_KEY",
  "X402_TRUSTED_PRICE_UNITS",
  "X402_UNTRUSTED_PRICE_UNITS",
];

test.describe("WardGate v2 Multi-User API, SIWE, Anti-Replay & MCP E2E", () => {
test.before(async () => {
  savedEnv = {};
  for (const k of OVERRIDDEN_ENV_KEYS) {
    savedEnv[k] = process.env[k];
  }

  // Isolated in-memory DB & fresh cryptographic secrets
  process.env.TURSO_DATABASE_URL = "";
  process.env.WARDGATE_LOCAL_DB_URL = ":memory:";
  process.env.SERVER_PEPPER = "e2e-test-pepper-64-bytes-wardgate-v2-multiuser-split-secret-key";
  process.env.SESSION_COOKIE_SECRET = "e2e-test-session-hmac-secret-wardgate-v2";
  resetDbForTests();

  hh = await network.create();
  const { ethers } = hh;
  const [deployer, , , trustedMerchant, untrustedMerchant, attacker] = await ethers.getSigners();
  const net = await ethers.provider.getNetwork();

  // Dedicated relayer wallet funded with gas only (0 tUSD8)
  const relayerWallet = ethers.Wallet.createRandom();
  await (
    await deployer.sendTransaction({
      to: relayerWallet.address,
      value: ethers.parseEther("5.0"),
    })
  ).wait();

  // Deploy 6-decimal EIP-2612 tUSD8 fixture, RegistryV2, VaultV2 impl, and VaultFactory
  const TokenFactory = await ethers.getContractFactory("ERC20PermitTestFixture", deployer);
  const tusd8 = await TokenFactory.deploy();
  await tusd8.waitForDeployment();

  const RegistryFactory = await ethers.getContractFactory("ERC8004RegistryV2", deployer);
  const registryV2 = await RegistryFactory.deploy(deployer.address);
  await registryV2.waitForDeployment();

  const ImplFactory = await ethers.getContractFactory("WardGateVaultV2", deployer);
  const vaultImpl = await ImplFactory.deploy();
  await vaultImpl.waitForDeployment();

  const VaultFactoryContract = await ethers.getContractFactory("WardGateVaultFactory", deployer);
  const vaultFactory = await VaultFactoryContract.deploy(
    await vaultImpl.getAddress(),
    await tusd8.getAddress(),
    await registryV2.getAddress(),
    deployer.address
  );
  await vaultFactory.waitForDeployment();

  await (await registryV2.setVaultFactory(await vaultFactory.getAddress())).wait();

  // Register & attest trusted merchant (92/100); register unattested merchant (<=65)
  await (await registryV2.registerFor(trustedMerchant.address, "/erc8004/trusted-oracle.json")).wait();
  await (await registryV2.setAttestedScore(trustedMerchant.address, 92, "Audited oracle")).wait();
  await (await registryV2.registerFor(untrustedMerchant.address, "/erc8004/untrusted-endpoint.json")).wait();

  process.env.CHAIN_ID = String(net.chainId);
  process.env.TUSD8_ADDRESS = await tusd8.getAddress();
  process.env.REGISTRY_V2_ADDRESS = await registryV2.getAddress();
  process.env.VAULT_V2_IMPLEMENTATION_ADDRESS = await vaultImpl.getAddress();
  process.env.VAULT_FACTORY_ADDRESS = await vaultFactory.getAddress();
  process.env.TRUSTED_MERCHANT_ADDRESS = trustedMerchant.address;
  process.env.UNTRUSTED_MERCHANT_ADDRESS = untrustedMerchant.address;
  process.env.ATTACKER_ADDRESS = attacker.address;
  process.env.RELAYER_PRIVATE_KEY = relayerWallet.privateKey;
  process.env.X402_TRUSTED_PRICE_UNITS = "100000";
  process.env.X402_UNTRUSTED_PRICE_UNITS = "100000";

  setCustomProviderForTests(ethers.provider);

  server = createWardGateServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

test.after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  setCustomProviderForTests(null);
  for (const k of OVERRIDDEN_ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  resetDbForTests();
});

async function signInWithSiwe(signer) {
  const addr = await signer.getAddress();
  const nonceResp = await fetch(`${baseUrl}/api/auth?action=nonce&address=${addr}`);
  const nonceJson = await nonceResp.json();
  assert.equal(nonceResp.status, 200);
  assert.ok(nonceJson.message);

  const signature = await signer.signMessage(nonceJson.message);
  const verifyResp = await fetch(`${baseUrl}/api/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "verify",
      message: nonceJson.message,
      signature,
    }),
  });
  const verifyJson = await verifyResp.json();
  assert.equal(verifyResp.status, 200);
  assert.equal(verifyJson.authenticated, true);
  return { sessionToken: verifyJson.sessionToken, nonceMessage: nonceJson.message, signature };
}

async function callMcpRpc(mcpToken, method, params = {}, id = 1) {
  const resp = await fetch(`${baseUrl}/api/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${mcpToken}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });
  const json = await resp.json();
  return { status: resp.status, headers: resp.headers, json };
}

test("split-secret HKDF+AES-256-GCM envelope binds MCP token, SERVER_PEPPER, and vault AAD", () => {
  const { ethers } = hh;
  const sessionWallet = ethers.Wallet.createRandom();
  const vaultA = ethers.Wallet.createRandom().address;
  const vaultB = ethers.Wallet.createRandom().address;
  const { rawToken } = generateMcpToken();
  const { rawToken: wrongToken } = generateMcpToken();

  const envelope = wrapSessionPrivateKey(sessionWallet.privateKey, rawToken, vaultA);
  const unwrapped = unwrapSessionPrivateKey(envelope, rawToken, vaultA);
  assert.equal(unwrapped.toLowerCase(), sessionWallet.privateKey.toLowerCase());

  // Wrong MCP token fails AES-GCM authentication tag
  assert.throws(() => unwrapSessionPrivateKey(envelope, wrongToken, vaultA));

  // Cross-vault AAD substitution fails AES-GCM authentication tag
  assert.throws(() => unwrapSessionPrivateKey(envelope, rawToken, vaultB));
});

test("SSRF guard blocks loopback, private RFC1918, and cloud metadata IPs while allowing self testbed", async () => {
  await assert.rejects(() => validateSafeX402Url("http://127.0.0.1:22/ssh", baseUrl), /https/i);
  await assert.rejects(
    () => validateSafeX402Url("https://169.254.169.254/latest/meta-data/", baseUrl),
    /Blocked private/i
  );
  await assert.rejects(
    () => validateSafeX402Url("https://10.0.0.5/internal", baseUrl),
    /Blocked private/i
  );
  await assert.rejects(
    () => validateSafeX402Url("https://localhost:8443/api", baseUrl),
    /Blocked internal/i
  );

  const allowed = await validateSafeX402Url("/api/x402/trusted", baseUrl);
  assert.equal(allowed, `${baseUrl}/api/x402/trusted`);
});

test("multi-user E2E: SIWE isolation, Streamable HTTP MCP, Automatic vs Manual modes, and x402 anti-replay", async () => {
  const { ethers } = hh;
  const [deployer, alice, bob] = await ethers.getSigners();

  const tusd8 = await ethers.getContractAt("ERC20PermitTestFixture", process.env.TUSD8_ADDRESS, deployer);
  const factory = await ethers.getContractAt("WardGateVaultFactory", process.env.VAULT_FACTORY_ADDRESS, deployer);

  // Mint 25 tUSD8 each to Alice and Bob
  await (await tusd8.mint(alice.address, 25_000_000n)).wait();
  await (await tusd8.mint(bob.address, 25_000_000n)).wait();

  // 1. Alice deploys Vault in AUTOMATIC mode (0) and deposits 10 tUSD8 via EIP-2612 Permit
  await (await factory.connect(alice).createVault(0)).wait();
  const [aliceVaultAddr] = await factory.getVaultsByOwner(alice.address);
  const aliceVault = await ethers.getContractAt("WardGateVaultV2", aliceVaultAddr, alice);

  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const nonce = await tusd8.nonces(alice.address);
  const net = await ethers.provider.getNetwork();
  const permitSigRaw = await alice.signTypedData(
    {
      name: await tusd8.name(),
      version: "1",
      chainId: Number(net.chainId),
      verifyingContract: await tusd8.getAddress(),
    },
    {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    {
      owner: alice.address,
      spender: aliceVaultAddr,
      value: 10_000_000n,
      nonce,
      deadline,
    }
  );
  const permitSig = ethers.Signature.from(permitSigRaw);
  await (
    await aliceVault.depositWithPermit(10_000_000n, deadline, permitSig.v, permitSig.r, permitSig.s)
  ).wait();

  // 2. Bob deploys Vault in MANUAL_APPROVAL mode (1) and deposits 10 tUSD8
  await (await factory.connect(bob).createVault(1)).wait();
  const [bobVaultAddr] = await factory.getVaultsByOwner(bob.address);
  const bobVault = await ethers.getContractAt("WardGateVaultV2", bobVaultAddr, bob);
  await (await tusd8.connect(bob).approve(bobVaultAddr, 10_000_000n)).wait();
  await (await bobVault.deposit(10_000_000n)).wait();

  assert.notEqual(aliceVaultAddr.toLowerCase(), bobVaultAddr.toLowerCase());

  // 3. SIWE sign-in + Nonce anti-replay check
  const aliceAuth = await signInWithSiwe(alice);
  const bobAuth = await signInWithSiwe(bob);

  const replaySiwe = await fetch(`${baseUrl}/api/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "verify",
      message: aliceAuth.nonceMessage,
      signature: aliceAuth.signature,
    }),
  });
  assert.equal(replaySiwe.status, 401);

  // 4. Authorize scoped zero-gas session keys on Alice's and Bob's vaults & pair MCP tokens
  const aliceSessionWallet = ethers.Wallet.createRandom();
  const bobSessionWallet = ethers.Wallet.createRandom();
  const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 7 * 86400);

  await (
    await aliceVault.configureSession({
      sessionKey: aliceSessionWallet.address,
      expiresAt,
      cooldownSeconds: 0n,
      minReputationScore: 70,
      maxPerTx: 2_000_000n,
      autoApproveMaxTx: 1_000_000n,
      dailyCap: 5_000_000n,
      weeklyCap: 15_000_000n,
      monthlyCap: 40_000_000n,
      allowlistOnly: false,
      requirePreApprovedIntent: false,
    })
  ).wait();

  await (
    await bobVault.configureSession({
      sessionKey: bobSessionWallet.address,
      expiresAt,
      cooldownSeconds: 0n,
      minReputationScore: 70,
      maxPerTx: 2_000_000n,
      autoApproveMaxTx: 1_000_000n,
      dailyCap: 5_000_000n,
      weeklyCap: 15_000_000n,
      monthlyCap: 40_000_000n,
      allowlistOnly: false,
      requirePreApprovedIntent: false,
    })
  ).wait();

  const alicePairResp = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": aliceAuth.sessionToken,
    },
    body: JSON.stringify({
      action: "create",
      vaultAddress: aliceVaultAddr,
      sessionKeyAddress: aliceSessionWallet.address,
      sessionPrivateKey: aliceSessionWallet.privateKey,
      agentName: "Alice Claude Agent",
      custodyMode: "envelope",
    }),
  });
  const alicePairJson = await alicePairResp.json();
  assert.equal(alicePairResp.status, 200);
  assert.match(alicePairJson.mcpToken, /^wg_mcp_/);

  const bobPairResp = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": bobAuth.sessionToken,
    },
    body: JSON.stringify({
      action: "create",
      vaultAddress: bobVaultAddr,
      sessionKeyAddress: bobSessionWallet.address,
      sessionPrivateKey: bobSessionWallet.privateKey,
      agentName: "Bob Cursor Agent",
      custodyMode: "envelope",
    }),
  });
  const bobPairJson = await bobPairResp.json();
  assert.equal(bobPairResp.status, 200);

  // 5. Strict Multi-User Tenant Isolation Checks
  const crossVaultReg = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": aliceAuth.sessionToken,
    },
    body: JSON.stringify({
      action: "register_vault",
      vaultAddress: bobVaultAddr,
    }),
  });
  assert.equal(crossVaultReg.status, 403);

  const crossHistory = await fetch(`${baseUrl}/api/payments?vault=${bobVaultAddr}`, {
    headers: { "X-WardGate-Session": aliceAuth.sessionToken },
  });
  assert.equal(crossHistory.status, 403);

  const crossRevoke = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": aliceAuth.sessionToken,
    },
    body: JSON.stringify({
      action: "revoke",
      agentId: bobPairJson.agent.id,
    }),
  });
  const crossRevokeJson = await crossRevoke.json();
  assert.equal(crossRevokeJson.revoked, false);

  // 6. OAuth Protected Resource Discovery (root + RFC 9728 path-suffixed) & Unauthenticated MCP Challenge
  const wellKnown = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
  assert.equal(wellKnown.status, 200);
  const wellKnownJson = await wellKnown.json();
  assert.equal(wellKnownJson.resource, `${baseUrl}/api/mcp`);

  const wellKnownSuffixed = await fetch(`${baseUrl}/.well-known/oauth-protected-resource/api/mcp`);
  assert.equal(wellKnownSuffixed.status, 200);
  const wellKnownSuffixedJson = await wellKnownSuffixed.json();
  assert.equal(wellKnownSuffixedJson.resource, `${baseUrl}/api/mcp`);

  const unauthMcp = await fetch(`${baseUrl}/api/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  assert.equal(unauthMcp.status, 401);
  assert.match(unauthMcp.headers.get("www-authenticate") || "", /Bearer/i);

  // 7. MCP Protocol Handshake, Version Negotiation, Notifications, SSE Framing & Discovery Methods
  const initRpc = await callMcpRpc(alicePairJson.mcpToken, "initialize", {});
  assert.equal(initRpc.status, 200);
  assert.equal(initRpc.json.result.protocolVersion, "2025-03-26");
  assert.ok(initRpc.headers.get("mcp-session-id"));

  const initModernRpc = await callMcpRpc(alicePairJson.mcpToken, "initialize", {
    protocolVersion: "2025-06-18",
  });
  assert.equal(initModernRpc.status, 200);
  assert.equal(initModernRpc.json.result.protocolVersion, "2025-06-18");
  assert.equal(initModernRpc.headers.get("mcp-protocol-version"), "2025-06-18");

  const notifResp = await fetch(`${baseUrl}/api/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${alicePairJson.mcpToken}`,
      "MCP-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  assert.equal(notifResp.status, 202);

  const authGetResp = await fetch(`${baseUrl}/api/mcp`, {
    method: "GET",
    headers: { Authorization: `Bearer ${alicePairJson.mcpToken}` },
  });
  assert.equal(authGetResp.status, 405);
  assert.match(authGetResp.headers.get("allow") || "", /POST/);

  const ssePostResp = await fetch(`${baseUrl}/api/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      Authorization: `Bearer ${alicePairJson.mcpToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 77, method: "ping" }),
  });
  assert.equal(ssePostResp.status, 200);
  assert.match(ssePostResp.headers.get("content-type") || "", /text\/event-stream/);
  const sseText = await ssePostResp.text();
  assert.match(sseText, /event: message/);
  assert.match(sseText, /"id":77/);

  const listRpc = await callMcpRpc(alicePairJson.mcpToken, "tools/list", {});
  assert.equal(listRpc.json.result.tools.length, 6);

  const resourcesRpc = await callMcpRpc(alicePairJson.mcpToken, "resources/list", {});
  assert.deepEqual(resourcesRpc.json.result.resources, []);

  const promptsRpc = await callMcpRpc(alicePairJson.mcpToken, "prompts/list", {});
  assert.deepEqual(promptsRpc.json.result.prompts, []);

  // 8. Alice (AUTOMATIC mode) calls wardgate_fetch_x402 on /api/x402/trusted -> auto-settles & returns 200 OK!
  const aliceX402Call = await callMcpRpc(alicePairJson.mcpToken, "tools/call", {
    name: "wardgate_fetch_x402",
    arguments: {
      url: "/api/x402/trusted",
      reason: "Fetch real-time Aevum market risk feed",
      maxAmountTusd8: "0.50",
    },
  });
  const aliceResult = JSON.parse(aliceX402Call.json.result.content[0].text);
  assert.equal(aliceResult.status, 200);
  assert.equal(aliceResult.outcome, "settled_and_unlocked");
  assert.ok(aliceResult.txHash);
  assert.equal(aliceResult.unlockedData.unlocked, true);

  // 9. Anti-Replay Verification: Re-submitting Alice's already-consumed txHash must fail with 402 PROOF_ALREADY_CONSUMED
  const replayProofHeader = encodeX402Header({
    txHash: aliceResult.txHash,
    vaultAddress: aliceVaultAddr,
  });
  const replayX402Resp = await fetch(`${baseUrl}/api/x402/trusted`, {
    headers: { "PAYMENT-SIGNATURE": replayProofHeader },
  });
  const replayX402Body = await replayX402Resp.json();
  assert.equal(replayX402Resp.status, 402);
  assert.equal(replayX402Body.code, "PROOF_ALREADY_CONSUMED");

  // 10. Bob (MANUAL_APPROVAL mode) calls wardgate_fetch_x402 on the SAME high-trust oracle (score 92)
  //     Trust model MUST NOT auto-execute in Manual Mode -> held pending owner approval!
  const bobX402Call = await callMcpRpc(bobPairJson.mcpToken, "tools/call", {
    name: "wardgate_fetch_x402",
    arguments: {
      url: "/api/x402/trusted",
      reason: "Manual mode test against high-trust oracle",
      maxAmountTusd8: "0.50",
    },
  });
  const bobHoldResult = JSON.parse(bobX402Call.json.result.content[0].text);
  assert.equal(bobHoldResult.status, 202);
  assert.equal(bobHoldResult.outcome, "pending_owner_approval");
  assert.equal(bobHoldResult.quarantineId, "0");
  assert.equal(bobHoldResult.holdReason, "MANUAL_MODE");

  // Verify Bob's vault still holds all 10.00 tUSD8 (0.10 reserved, 9.90 available)
  assert.equal(await bobVault.vaultBalance(), 10_000_000n);
  assert.equal(await bobVault.availableBalance(), 9_900_000n);

  // 11. Bob explicitly approves #0 on-chain; Bob's MCP agent polls wardgate_check_payment_status -> unlocks HTTP 200!
  const approveTx = await bobVault.approveQuarantined(0);
  const approveReceipt = await approveTx.wait();
  await fetch(`${baseUrl}/api/payments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": bobAuth.sessionToken,
    },
    body: JSON.stringify({
      action: "record_resolution",
      vaultAddress: bobVaultAddr,
      qId: 0,
      status: "approved",
      txHash: approveReceipt.hash,
    }),
  });

  const bobCheckCall = await callMcpRpc(bobPairJson.mcpToken, "tools/call", {
    name: "wardgate_check_payment_status",
    arguments: { quarantineId: "0" },
  });
  const bobCheckResult = JSON.parse(bobCheckCall.json.result.content[0].text);
  assert.equal(bobCheckResult.status, "approved_and_settled");
  assert.equal(bobCheckResult.unlockedX402Data.unlocked, true);

  // 12. Instant Off-Chain MCP Token Revocation (<50ms, 0 gas)
  const revokeResp = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": aliceAuth.sessionToken,
    },
    body: JSON.stringify({
      action: "revoke",
      agentId: alicePairJson.agent.id,
    }),
  });
  assert.equal((await revokeResp.json()).revoked, true);

  const postRevokeMcp = await callMcpRpc(alicePairJson.mcpToken, "tools/list", {});
  assert.equal(postRevokeMcp.status, 401);
});
});
