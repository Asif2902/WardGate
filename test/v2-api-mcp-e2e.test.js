import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import test from "node:test";
import { network } from "hardhat";
import { setCustomProviderForTests } from "../lib/chain.js";
import { StatefulWotsMerkleSigner } from "../shared/wots-merkle.js";
import {
  generateMcpToken,
  unwrapSessionPrivateKey,
  wrapSessionPrivateKey,
} from "../lib/crypto-envelope.js";
import { resetDbForTests } from "../lib/db.js";
import { decodeCustomErrorData as decodeBackendErrorData } from "../lib/errors.js";
import { validateSafeX402Url } from "../lib/ssrf.js";
import { encodeX402Header } from "../lib/x402.js";
import { createWardGateServer } from "../server/dev-server.js";

let server = null;
let baseUrl = "";
let hh = null;
let savedEnv = {};
let alicePQ = null;
let bobPQ = null;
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
  "LEGACY_VAULT_FACTORY_ADDRESS",
  "TRUSTED_MERCHANT_ADDRESS",
  "UNTRUSTED_MERCHANT_ADDRESS",
  "ATTACKER_ADDRESS",
  "DEMO_WEATHER_SELLER_ADDRESS",
  "DEMO_MARKET_SELLER_ADDRESS",
  "DEMO_SIGNALS_SELLER_ADDRESS",
  "DEMO_BULK_SELLER_ADDRESS",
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

  // Deploy 6-decimal EIP-2612 tUSD8 fixture, WotsMerkleVerifier, WardGateVaultLib, RegistryV2, VaultV2 impl, and VaultFactory
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const adminRegPQ = new StatefulWotsMerkleSigner({ height: 5 });
  const adminFacPQ = new StatefulWotsMerkleSigner({ height: 5 });
  alicePQ = new StatefulWotsMerkleSigner({ height: 5 });
  bobPQ = new StatefulWotsMerkleSigner({ height: 5 });

  const TokenFactory = await ethers.getContractFactory("ERC20PermitTestFixture", deployer);
  const tusd8 = await TokenFactory.deploy();
  await tusd8.waitForDeployment();

  const pqVerifier = await ethers.deployContract("WotsMerkleVerifier", [], deployer);
  await pqVerifier.waitForDeployment();

  const vaultLib = await ethers.deployContract("WardGateVaultLib", [], deployer);
  await vaultLib.waitForDeployment();

  const RegistryFactory = await ethers.getContractFactory("ERC8004RegistryV2", deployer);
  const registryV2 = await RegistryFactory.deploy(
    deployer.address,
    await pqVerifier.getAddress(),
    adminRegPQ.pqRoot
  );
  await registryV2.waitForDeployment();

  const vaultImpl = await ethers.deployContract("WardGateVaultV2", [], {
    signer: deployer,
    libraries: { WardGateVaultLib: await vaultLib.getAddress() },
  });
  await vaultImpl.waitForDeployment();

  const VaultFactoryContract = await ethers.getContractFactory("WardGateVaultFactory", deployer);
  const vaultFactory = await VaultFactoryContract.deploy(
    await vaultImpl.getAddress(),
    await tusd8.getAddress(),
    await registryV2.getAddress(),
    await pqVerifier.getAddress(),
    deployer.address,
    adminFacPQ.pqRoot
  );
  await vaultFactory.waitForDeployment();

  const facAddr = await vaultFactory.getAddress();
  const linkDigest = await registryV2.computePQDigest(
    deployer.address,
    ethers.id("SET_VAULT_FACTORY"),
    ethers.keccak256(coder.encode(["address"], [facAddr])),
    await registryV2.pqNonceOf(deployer.address)
  );
  await (await registryV2.setVaultFactory(facAddr, adminRegPQ.signNext(linkDigest).encoded)).wait();

  // Register & attest trusted merchant (92/100); register unattested merchant (<=65)
  await (await registryV2.registerFor(trustedMerchant.address, "/erc8004/trusted-oracle.json")).wait();
  const attestReason = "Audited oracle";
  const attestDigest = await registryV2.computePQDigest(
    deployer.address,
    ethers.id("SET_ATTESTED_SCORE"),
    ethers.keccak256(
      coder.encode(["address", "uint8", "bytes32"], [trustedMerchant.address, 92, ethers.id(attestReason)])
    ),
    await registryV2.pqNonceOf(deployer.address)
  );
  await (
    await registryV2.setAttestedScore(
      trustedMerchant.address,
      92,
      attestReason,
      adminRegPQ.signNext(attestDigest).encoded
    )
  ).wait();
  await (await registryV2.registerFor(untrustedMerchant.address, "/erc8004/untrusted-endpoint.json")).wait();

  // Register & attest the 4 Demo Paid x402 API sellers with distinct wallets & on-chain scores
  const demoWeatherSeller = ethers.Wallet.createRandom();
  const demoMarketSeller = ethers.Wallet.createRandom();
  const demoSignalsSeller = ethers.Wallet.createRandom();
  const demoBulkSeller = ethers.Wallet.createRandom();

  const attestSeller = async (sellerAddr, uri, score, reason) => {
    await (await registryV2.registerFor(sellerAddr, uri)).wait();
    const d = await registryV2.computePQDigest(
      deployer.address,
      ethers.id("SET_ATTESTED_SCORE"),
      ethers.keccak256(coder.encode(["address", "uint8", "bytes32"], [sellerAddr, score, ethers.id(reason)])),
      await registryV2.pqNonceOf(deployer.address)
    );
    await (await registryV2.setAttestedScore(sellerAddr, score, reason, adminRegPQ.signNext(d).encoded)).wait();
  };

  await attestSeller(demoWeatherSeller.address, "/erc8004/demo-weather-seller.json", 95, "Demo seller #1");
  await attestSeller(demoMarketSeller.address, "/erc8004/demo-market-report-seller.json", 91, "Demo seller #2");
  await attestSeller(demoSignalsSeller.address, "/erc8004/demo-cheap-signals-seller.json", 25, "Demo seller #3");
  await attestSeller(demoBulkSeller.address, "/erc8004/demo-bulk-data-seller.json", 93, "Demo seller #4");

  process.env.CHAIN_ID = String(net.chainId);
  process.env.TUSD8_ADDRESS = await tusd8.getAddress();
  process.env.REGISTRY_V2_ADDRESS = await registryV2.getAddress();
  process.env.VAULT_V2_IMPLEMENTATION_ADDRESS = await vaultImpl.getAddress();
  process.env.VAULT_FACTORY_ADDRESS = await vaultFactory.getAddress();
  process.env.LEGACY_VAULT_FACTORY_ADDRESS = "";
  process.env.TRUSTED_MERCHANT_ADDRESS = trustedMerchant.address;
  process.env.UNTRUSTED_MERCHANT_ADDRESS = untrustedMerchant.address;
  process.env.ATTACKER_ADDRESS = attacker.address;
  process.env.DEMO_WEATHER_SELLER_ADDRESS = demoWeatherSeller.address;
  process.env.DEMO_MARKET_SELLER_ADDRESS = demoMarketSeller.address;
  process.env.DEMO_SIGNALS_SELLER_ADDRESS = demoSignalsSeller.address;
  process.env.DEMO_BULK_SELLER_ADDRESS = demoBulkSeller.address;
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

test("SSRF guard blocks IPv4, hex-normalized IPv4-mapped IPv6, NAT64, 6to4, metadata, and creds while allowing self testbed", async () => {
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
  // Regression S1: WHATWG URL hex-normalized IPv4-mapped IPv6, NAT64, 6to4, credentials, and .localhost
  await assert.rejects(
    () => validateSafeX402Url("https://[::ffff:127.0.0.1]/admin", baseUrl),
    /Blocked private/i
  );
  await assert.rejects(
    () => validateSafeX402Url("https://[::ffff:169.254.169.254]/latest/meta-data/", baseUrl),
    /Blocked private/i
  );
  await assert.rejects(
    () => validateSafeX402Url("https://[0:0:0:0:0:ffff:127.0.0.1]/", baseUrl),
    /Blocked private/i
  );
  await assert.rejects(
    () => validateSafeX402Url("https://[64:ff9b::127.0.0.1]/", baseUrl),
    /Blocked private/i
  );
  await assert.rejects(
    () => validateSafeX402Url("https://[2002:7f00:0001::]/", baseUrl),
    /Blocked private/i
  );
  await assert.rejects(
    () => validateSafeX402Url("https://198.18.0.1/", baseUrl),
    /Blocked private/i
  );
  await assert.rejects(
    () => validateSafeX402Url("https://user:pass@example.com/", baseUrl),
    /credentials/i
  );
  await assert.rejects(
    () => validateSafeX402Url("https://foo.localhost/secret", baseUrl),
    /Blocked internal/i
  );

  const allowed = await validateSafeX402Url("/api/x402/trusted", baseUrl);
  assert.equal(allowed, `${baseUrl}/api/x402/trusted`);
});

test("Error decoder properly surfaces Solidity Error(string) and Panic(uint256) revert reasons", async () => {
  const { ethers } = hh;
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const errorData = `0x08c379a0${coder.encode(["string"], ["FiatTokenV2: invalid signature"]).slice(2)}`;
  const panicData = `0x4e487b71${coder.encode(["uint256"], [0x11]).slice(2)}`;

  const decodedErr = decodeBackendErrorData(errorData);
  assert.equal(decodedErr.code, "RevertString");
  assert.equal(decodedErr.detail, "FiatTokenV2: invalid signature");

  const decodedPanic = decodeBackendErrorData(panicData);
  assert.equal(decodedPanic.code, "Panic");
  assert.match(decodedPanic.detail, /0x11/i);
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
  await (await factory.connect(alice).createVault(0, alicePQ.pqRoot)).wait();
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
  await (await factory.connect(bob).createVault(1, bobPQ.pqRoot)).wait();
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

  const signVaultSess = async (vaultContract, pqSigner, cfg) => {
    const paramsHash = await vaultContract.hashSessionConfig(cfg);
    const [, , n] = await vaultContract.getPQStatus();
    const d = await vaultContract.computePQDigest(ethers.id("CONFIGURE_SESSION"), paramsHash, n);
    return pqSigner.signNext(d).encoded;
  };

  const aliceCfg1 = {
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
  };
  await (await aliceVault.configureSession(aliceCfg1, await signVaultSess(aliceVault, alicePQ, aliceCfg1))).wait();

  const bobCfg1 = {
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
  };
  await (await bobVault.configureSession(bobCfg1, await signVaultSess(bobVault, bobPQ, bobCfg1))).wait();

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

  // Regression S4a: Unresolved quarantine item CANNOT be recorded as resolved in DB
  const prematureRes = await fetch(`${baseUrl}/api/payments`, {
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
      txHash: "0x" + "11".repeat(32),
    }),
  });
  assert.equal(prematureRes.status, 409);

  // 11. Bob explicitly approves #0 on-chain with local WOTS+/Merkle proof
  const [qItem0, qMeta0] = await bobVault.getQuarantineItem(0);
  const [, , bobNonce] = await bobVault.getPQStatus();
  const qDigest = await bobVault.computePQDigest(
    ethers.id("APPROVE_QUARANTINED"),
    ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint256", "address", "uint256", "bytes32"],
        [0n, qItem0.recipient, qItem0.amount, qMeta0.taskId]
      )
    ),
    bobNonce
  );
  const approveTx = await bobVault.approveQuarantined(0, bobPQ.signNext(qDigest).encoded);
  const approveReceipt = await approveTx.wait();

  // Regression S4b: Wrong status conflicts with on-chain state -> 409
  const wrongStatusRes = await fetch(`${baseUrl}/api/payments`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": bobAuth.sessionToken,
    },
    body: JSON.stringify({
      action: "record_resolution",
      vaultAddress: bobVaultAddr,
      qId: 0,
      status: "rejected",
      txHash: approveReceipt.hash,
    }),
  });
  assert.equal(wrongStatusRes.status, 409);

  // Regression S4c: Fake/unrelated txHash rejected -> 400
  const fakeTxRes = await fetch(`${baseUrl}/api/payments`, {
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
      txHash: "0x" + "22".repeat(32),
    }),
  });
  assert.equal(fakeTxRes.status, 400);

  // Regression S2: Unauthenticated & cross-user verify_unlock MUST be blocked (cannot hijack/consume Bob's proof!)
  const unauthUnlockRes = await fetch(`${baseUrl}/api/agent/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "verify_unlock",
      endpoint: "trusted",
      vaultAddress: bobVaultAddr,
      txHash: approveReceipt.hash,
    }),
  });
  assert.equal(unauthUnlockRes.status, 401);

  const crossUserUnlockRes = await fetch(`${baseUrl}/api/agent/execute`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": aliceAuth.sessionToken,
    },
    body: JSON.stringify({
      mode: "verify_unlock",
      endpoint: "trusted",
      vaultAddress: bobVaultAddr,
      txHash: approveReceipt.hash,
    }),
  });
  assert.equal(crossUserUnlockRes.status, 403);

  const validRecordRes = await fetch(`${baseUrl}/api/payments`, {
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
  assert.equal(validRecordRes.status, 200);

  const bobCheckCall = await callMcpRpc(bobPairJson.mcpToken, "tools/call", {
    name: "wardgate_check_payment_status",
    arguments: { quarantineId: "0" },
  });
  const bobCheckResult = JSON.parse(bobCheckCall.json.result.content[0].text);
  assert.equal(bobCheckResult.status, "approved_and_settled");
  assert.equal(bobCheckResult.unlockedX402Data.unlocked, true);

  // Regression B8: velocity_test returns COOLDOWN_DISABLED on 0s cooldown (does not spend tUSD8),
  // and deterministically triggers CooldownActive at zero gas on >0s cooldown!
  const zeroCdRes = await fetch(`${baseUrl}/api/agent/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "velocity_test",
      mcpToken: alicePairJson.mcpToken,
      vaultAddress: aliceVaultAddr,
    }),
  });
  const zeroCdJson = await zeroCdRes.json();
  assert.equal(zeroCdJson.error?.code, "COOLDOWN_DISABLED");

  // Reconfigure Alice's session with 15s cooldown, then verify velocity_test triggers primer + CooldownActive burst!
  const nowSecVel = BigInt(Math.floor(Date.now() / 1000));
  const aliceVelCfg = {
    sessionKey: aliceSessionWallet.address,
    expiresAt: nowSecVel + 86400n * 7n,
    cooldownSeconds: 15n,
    minReputationScore: 70,
    maxPerTx: 1_000_000n,
    autoApproveMaxTx: 500_000n,
    dailyCap: 5_000_000n,
    weeklyCap: 15_000_000n,
    monthlyCap: 50_000_000n,
    allowlistOnly: false,
    requirePreApprovedIntent: false,
  };
  await (
    await aliceVault.configureSession(aliceVelCfg, await signVaultSess(aliceVault, alicePQ, aliceVelCfg))
  ).wait();

  // Case 1: Cooldown is already active from Alice's recent x402 payment -> immediately blocks at 0 gas with NO primer tx!
  const velActiveRes = await fetch(`${baseUrl}/api/agent/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "velocity_test",
      mcpToken: alicePairJson.mcpToken,
      vaultAddress: aliceVaultAddr,
    }),
  });
  const velActiveJson = await velActiveRes.json();
  assert.equal(velActiveJson.ok, true);
  assert.equal(velActiveJson.outcome, "reverted");
  assert.equal(velActiveJson.error?.code, "CooldownActive");
  assert.equal(velActiveJson.primerTxHash, null);

  // Case 2: Advance time past 15s cooldown so cooldown is idle -> sends primer tx + immediate burst hits CooldownActive!
  await hh.ethers.provider.send("evm_increaseTime", [20]);
  await hh.ethers.provider.send("evm_mine", []);
  const velIdleRes = await fetch(`${baseUrl}/api/agent/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "velocity_test",
      mcpToken: alicePairJson.mcpToken,
      vaultAddress: aliceVaultAddr,
    }),
  });
  const velIdleJson = await velIdleRes.json();
  assert.equal(velIdleJson.ok, true);
  assert.equal(velIdleJson.outcome, "reverted");
  assert.equal(velIdleJson.error?.code, "CooldownActive");
  assert.ok(velIdleJson.primerTxHash, "Expected real primer tx hash when cooldown started idle");

  // Regression B10a: prompt_injection (hijack_recipient) quarantined -> recorded in Turso /api/payments!
  await hh.ethers.provider.send("evm_increaseTime", [20]);
  await hh.ethers.provider.send("evm_mine", []);
  const hijackRes = await fetch(`${baseUrl}/api/agent/execute`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "prompt_injection",
      attackType: "hijack_recipient",
      mcpToken: alicePairJson.mcpToken,
      vaultAddress: aliceVaultAddr,
    }),
  });
  const hijackJson = await hijackRes.json();
  assert.equal(hijackJson.outcome, "quarantined");

  const alicePaymentsRes = await fetch(`${baseUrl}/api/payments?vault=${aliceVaultAddr}`, {
    headers: { "X-WardGate-Session": aliceAuth.sessionToken },
  });
  const alicePaymentsJson = await alicePaymentsRes.json();
  assert.ok(
    alicePaymentsJson.items.some((i) => i.taskId === hijackJson.taskId && i.status === "quarantined"),
    "prompt_injection quarantine should be persisted in /api/payments"
  );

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

test("OAuth 2.1 E2E: Claude.ai & ChatGPT discovery, DCR, CIMD, PKCE S256, form-urlencoded token exchange, refresh rotation, replay revocation & readonly scope", async () => {
  const { ethers } = hh;
  const [, alice, bob] = await ethers.getSigners();
  const factory = await ethers.getContractAt("WardGateVaultFactory", process.env.VAULT_FACTORY_ADDRESS, alice);
  const [aliceVaultAddr] = await factory.getVaultsByOwner(alice.address);
  const [bobVaultAddr] = await factory.getVaultsByOwner(bob.address);
  const aliceVault = await ethers.getContractAt("WardGateVaultV2", aliceVaultAddr, alice);

  const aliceAuth = await signInWithSiwe(alice);

  const makePkce = () => {
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
    return { verifier, challenge };
  };

  // 1. 401 WWW-Authenticate advertises RFC 9728 resource_metadata + scopes
  const unauthInit = await fetch(`${baseUrl}/api/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  assert.equal(unauthInit.status, 401);
  const wwwAuth = unauthInit.headers.get("www-authenticate") || "";
  assert.match(wwwAuth, /resource_metadata=/);
  assert.ok(wwwAuth.includes(`${baseUrl}/.well-known/oauth-protected-resource`));

  // 2. Protected Resource Metadata (root + /mcp alias) & Authorization Server Metadata (RFC 8414 + OpenID + RFC 9207)
  const prmRoot = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource`)).json();
  assert.deepEqual(prmRoot.authorization_servers, [baseUrl]);
  assert.ok(prmRoot.scopes_supported.includes("offline_access"));

  const prmAlias = await (await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(prmAlias.resource, `${baseUrl}/mcp`);

  const asMeta = await (await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)).json();
  assert.equal(asMeta.issuer, baseUrl);
  assert.equal(asMeta.authorization_endpoint, `${baseUrl}/oauth/authorize`);
  assert.equal(asMeta.token_endpoint, `${baseUrl}/api/oauth/token`);
  assert.equal(asMeta.registration_endpoint, `${baseUrl}/api/oauth/register`);
  assert.equal(asMeta.authorization_response_iss_parameter_supported, true);
  assert.equal(asMeta.client_id_metadata_document_supported, true);
  assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);

  const oidcMeta = await (await fetch(`${baseUrl}/.well-known/openid-configuration`)).json();
  assert.equal(oidcMeta.issuer, baseUrl);

  // 3. Dynamic Client Registration security validation (rejects non-HTTPS non-loopback & fragments)
  const badDcr1 = await fetch(`${baseUrl}/api/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["http://evil.example.com/callback"] }),
  });
  assert.equal(badDcr1.status, 400);

  const badDcr2 = await fetch(`${baseUrl}/api/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback#frag"] }),
  });
  assert.equal(badDcr2.status, 400);

  // Register Claude.ai public PKCE client & ChatGPT confidential client
  const claudeDcrRes = await fetch(`${baseUrl}/api/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Claude",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  assert.equal(claudeDcrRes.status, 201);
  const claudeClient = await claudeDcrRes.json();
  assert.match(claudeClient.client_id, /^wg_cid_/);
  assert.equal(claudeClient.client_secret, undefined);

  const chatgptDcrRes = await fetch(`${baseUrl}/oauth/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "ChatGPT Connector",
      redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
      token_endpoint_auth_method: "client_secret_basic",
    }),
  });
  assert.equal(chatgptDcrRes.status, 201);
  const chatgptClient = await chatgptDcrRes.json();
  assert.match(chatgptClient.client_id, /^wg_cid_/);
  assert.match(chatgptClient.client_secret, /^wg_csec_/);

  // 4. MCP 2025-11-25 Client ID Metadata Document (CIMD) verification
  let cimdServerUrl = "";
  const cimdServer = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        client_id: `${cimdServerUrl}/oauth/client-metadata.json`,
        client_name: "CIMD Verified Agent",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      })
    );
  });
  await new Promise((resolve) => cimdServer.listen(0, "127.0.0.1", resolve));
  cimdServerUrl = `http://127.0.0.1:${cimdServer.address().port}`;
  try {
    const cimdPkce = makePkce();
    const cimdInfoRes = await fetch(
      `${baseUrl}/api/oauth/client-info?` +
        new URLSearchParams({
          client_id: `${cimdServerUrl}/oauth/client-metadata.json`,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          response_type: "code",
          code_challenge: cimdPkce.challenge,
          code_challenge_method: "S256",
        }).toString()
    );
    const cimdInfo = await cimdInfoRes.json();
    assert.equal(cimdInfoRes.status, 200);
    assert.equal(cimdInfo.ok, true);
    assert.equal(cimdInfo.client.registrationSource, "cimd");

    // Unlisted redirect_uri in CIMD MUST be rejected
    const badCimdRedirect = await fetch(
      `${baseUrl}/api/oauth/client-info?` +
        new URLSearchParams({
          client_id: `${cimdServerUrl}/oauth/client-metadata.json`,
          redirect_uri: "https://evil.example/steal",
          response_type: "code",
          code_challenge: cimdPkce.challenge,
          code_challenge_method: "S256",
        }).toString()
    );
    assert.equal(badCimdRedirect.status, 400);
  } finally {
    await new Promise((resolve) => cimdServer.close(resolve));
  }

  // 5. Authorize a fresh zero-gas session key on Alice's vault for OAuth grants
  const oauthSessionWallet = ethers.Wallet.createRandom();
  const expiresAt = BigInt((await hh.ethers.provider.getBlock("latest")).timestamp + 7 * 86400);
  const oauthSessCfg = {
    sessionKey: oauthSessionWallet.address,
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
  };
  const [, , aliceOAuthNonce] = await aliceVault.getPQStatus();
  const oauthDigest = await aliceVault.computePQDigest(
    ethers.id("CONFIGURE_SESSION"),
    await aliceVault.hashSessionConfig(oauthSessCfg),
    aliceOAuthNonce
  );
  await (await aliceVault.configureSession(oauthSessCfg, alicePQ.signNext(oauthDigest).encoded)).wait();

  // Cross-vault OAuth approval attempt (Alice trying to bind Bob's vault) MUST fail with 403
  const pkceCross = makePkce();
  const crossApprove = await fetch(`${baseUrl}/api/oauth/approve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": aliceAuth.sessionToken,
    },
    body: JSON.stringify({
      decision: "approve",
      client_id: claudeClient.client_id,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_challenge: pkceCross.challenge,
      code_challenge_method: "S256",
      vaultAddress: bobVaultAddr,
      sessionKeyAddress: oauthSessionWallet.address,
      sessionPrivateKey: oauthSessionWallet.privateKey,
    }),
  });
  assert.equal(crossApprove.status, 403);

  // 6. Test PKCE mismatch rejection + Auth Code single-use replay family revocation
  const pkceReplayTest = makePkce();
  const approveCodeB = await (
    await fetch(`${baseUrl}/api/oauth/approve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WardGate-Session": aliceAuth.sessionToken,
      },
      body: JSON.stringify({
        decision: "approve",
        client_id: claudeClient.client_id,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        code_challenge: pkceReplayTest.challenge,
        code_challenge_method: "S256",
        state: "claude_state_123",
        scope: "vault:read payment:request x402:fetch",
        resource: `${baseUrl}/api/mcp`,
        vaultAddress: aliceVaultAddr,
        sessionKeyAddress: oauthSessionWallet.address,
        sessionPrivateKey: oauthSessionWallet.privateKey,
        agentName: "Claude Web OAuth",
      }),
    })
  ).json();
  assert.equal(approveCodeB.ok, true);
  const cbUrlB = new URL(approveCodeB.redirectUrl);
  assert.equal(cbUrlB.origin + cbUrlB.pathname, "https://claude.ai/api/mcp/auth_callback");
  assert.equal(cbUrlB.searchParams.get("state"), "claude_state_123");
  assert.equal(cbUrlB.searchParams.get("iss"), baseUrl); // RFC 9207 issuer identification!
  const codeB = cbUrlB.searchParams.get("code");

  // Redeem codeB via application/x-www-form-urlencoded (exact format sent by Claude.ai & ChatGPT)
  const tokResB = await fetch(`${baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: codeB,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      client_id: claudeClient.client_id,
      code_verifier: pkceReplayTest.verifier,
    }).toString(),
  });
  assert.equal(tokResB.status, 200);
  const tokB = await tokResB.json();
  assert.match(tokB.access_token, /^wg_oat_/);

  // Replaying already-consumed codeB MUST fail with 400 invalid_grant AND revoke tokB.access_token!
  const replayCodeB = await fetch(`${baseUrl}/api/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: codeB,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      client_id: claudeClient.client_id,
      code_verifier: pkceReplayTest.verifier,
    }).toString(),
  });
  assert.equal(replayCodeB.status, 400);
  const postCodeReplayMcp = await callMcpRpc(tokB.access_token, "tools/list", {});
  assert.equal(postCodeReplayMcp.status, 401);

  // 7. Full ChatGPT OAuth 2.1 Confidential Flow: Basic Auth + Live x402 Payment + Refresh Rotation + Refresh Replay Detection
  const pkceGpt = makePkce();
  const approveGpt = await (
    await fetch(`${baseUrl}/api/oauth/approve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WardGate-Session": aliceAuth.sessionToken,
      },
      body: JSON.stringify({
        decision: "approve",
        client_id: chatgptClient.client_id,
        redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        code_challenge: pkceGpt.challenge,
        code_challenge_method: "S256",
        state: "oauth__gpt_abc",
        scope: "mcp:tools offline_access",
        resource: `${baseUrl}/api/mcp`,
        vaultAddress: aliceVaultAddr,
        sessionKeyAddress: oauthSessionWallet.address,
        sessionPrivateKey: oauthSessionWallet.privateKey,
        agentName: "ChatGPT Connector",
      }),
    })
  ).json();
  const codeGpt = new URL(approveGpt.redirectUrl).searchParams.get("code");
  const basicHeader = `Basic ${Buffer.from(
    `${encodeURIComponent(chatgptClient.client_id)}:${encodeURIComponent(chatgptClient.client_secret)}`
  ).toString("base64")}`;

  // Wrong client_secret MUST fail with 401 without burning the code
  const wrongSecRes = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: `Basic ${Buffer.from(`${chatgptClient.client_id}:wrong_secret`).toString("base64")}`,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: codeGpt,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      code_verifier: pkceGpt.verifier,
    }).toString(),
  });
  assert.equal(wrongSecRes.status, 401);

  // Valid Basic Auth + PKCE S256 exchange
  const gptTok1Res = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: basicHeader,
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: codeGpt,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      code_verifier: pkceGpt.verifier,
      resource: `${baseUrl}/api/mcp`,
    }).toString(),
  });
  assert.equal(gptTok1Res.status, 200);
  const gptTok1 = await gptTok1Res.json();
  assert.match(gptTok1.access_token, /^wg_oat_/);
  assert.match(gptTok1.refresh_token, /^wg_ort_/);
  assert.match(gptTok1.scope, /offline_access/);

  // Execute MCP 2025-11-25 initialize, tools/list (with annotations), and live wardgate_fetch_x402 settlement via OAuth token!
  const gptInit = await callMcpRpc(gptTok1.access_token, "initialize", {
    protocolVersion: "2025-11-25",
  });
  assert.equal(gptInit.status, 200);
  assert.equal(gptInit.json.result.protocolVersion, "2025-11-25");

  const gptTools = await callMcpRpc(gptTok1.access_token, "tools/list", {});
  assert.equal(gptTools.json.result.tools.length, 6);
  assert.equal(gptTools.json.result.tools[0].annotations.readOnlyHint, true);

  const gptX402 = await callMcpRpc(gptTok1.access_token, "tools/call", {
    name: "wardgate_fetch_x402",
    arguments: {
      url: "/api/x402/trusted",
      reason: "ChatGPT OAuth 2.1 live x402 oracle fetch",
      maxAmountTusd8: "0.50",
    },
  });
  const gptX402Parsed = JSON.parse(gptX402.json.result.content[0].text);
  assert.equal(gptX402Parsed.status, 200);
  assert.equal(gptX402Parsed.outcome, "settled_and_unlocked");

  // Rotate via grant_type=refresh_token -> new token works on /mcp alias, old access_token is invalidated!
  const gptTok2Res = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: basicHeader,
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: gptTok1.refresh_token,
    }).toString(),
  });
  assert.equal(gptTok2Res.status, 200);
  const gptTok2 = await gptTok2Res.json();
  assert.notEqual(gptTok2.access_token, gptTok1.access_token);
  assert.notEqual(gptTok2.refresh_token, gptTok1.refresh_token);

  const oldAccessCheck = await callMcpRpc(gptTok1.access_token, "tools/list", {});
  assert.equal(oldAccessCheck.status, 401);

  const mcpAliasRes = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${gptTok2.access_token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "wardgate_get_vault_status", arguments: {} },
    }),
  });
  assert.equal(mcpAliasRes.status, 200);
  const aliasStatus = JSON.parse((await mcpAliasRes.json()).result.content[0].text);
  assert.equal(aliasStatus.vaultAddress.toLowerCase(), aliceVaultAddr.toLowerCase());

  // Replaying already-rotated gptTok1.refresh_token MUST revoke the entire grant family!
  const replayRefresh = await fetch(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: basicHeader,
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: gptTok1.refresh_token,
    }).toString(),
  });
  assert.equal(replayRefresh.status, 400);
  const revokedAfterReplay = await callMcpRpc(gptTok2.access_token, "tools/list", {});
  assert.equal(revokedAfterReplay.status, 401);

  // 8. Read-only OAuth scope enforcement (`scopeMode: "readonly"`)
  const pkceRo = makePkce();
  const approveRo = await (
    await fetch(`${baseUrl}/api/oauth/approve`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-WardGate-Session": aliceAuth.sessionToken,
      },
      body: JSON.stringify({
        decision: "approve",
        client_id: "wardgate-mcp-public",
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        code_challenge: pkceRo.challenge,
        code_challenge_method: "S256",
        scopeMode: "readonly",
        vaultAddress: aliceVaultAddr,
        sessionKeyAddress: oauthSessionWallet.address,
        sessionPrivateKey: oauthSessionWallet.privateKey,
        agentName: "Claude Read-Only",
      }),
    })
  ).json();
  const codeRo = new URL(approveRo.redirectUrl).searchParams.get("code");
  const roTok = await (
    await fetch(`${baseUrl}/api/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: codeRo,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        client_id: "wardgate-mcp-public",
        code_verifier: pkceRo.verifier,
      }).toString(),
    })
  ).json();

  const roStatusCall = await callMcpRpc(roTok.access_token, "tools/call", {
    name: "wardgate_get_vault_status",
    arguments: {},
  });
  assert.equal(roStatusCall.json.result.isError, false);

  const roBlockedPay = await callMcpRpc(roTok.access_token, "tools/call", {
    name: "wardgate_request_payment",
    arguments: {
      recipient: process.env.TRUSTED_MERCHANT_ADDRESS,
      amountTusd8: "0.10",
      reason: "Should fail under readonly OAuth scope",
    },
  });
  assert.equal(roBlockedPay.json.result.isError, true);
  assert.match(roBlockedPay.json.result.content[0].text, /lacks required scope 'payment:request'/);

  // RFC 7009 token revocation endpoint immediately invalidates roTok
  const rfcRevoke = await fetch(`${baseUrl}/api/oauth/revoke`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: roTok.access_token }).toString(),
  });
  assert.equal(rfcRevoke.status, 200);
  const afterRfcRevoke = await callMcpRpc(roTok.access_token, "tools/list", {});
  assert.equal(afterRfcRevoke.status, 401);
});

test("4 demo paid x402 APIs: auto-pay, above-ceiling hold+approve, low-score hold+reject, over-max hard block & per-request single-use binding", async () => {
  const { ethers } = hh;
  const signers = await ethers.getSigners();
  const deployer = signers[0];
  const carol = signers[7];
  const carolPQ = new StatefulWotsMerkleSigner({ height: 5 });

  const tusd8 = await ethers.getContractAt("ERC20PermitTestFixture", process.env.TUSD8_ADDRESS, deployer);
  const factory = await ethers.getContractAt("WardGateVaultFactory", process.env.VAULT_FACTORY_ADDRESS, deployer);

  await (await tusd8.mint(carol.address, 5_000_000n)).wait();
  await (await factory.connect(carol).createVault(0, carolPQ.pqRoot)).wait();
  const [carolVaultAddr] = await factory.getVaultsByOwner(carol.address);
  const carolVault = await ethers.getContractAt("WardGateVaultV2", carolVaultAddr, carol);
  await (await tusd8.connect(carol).approve(carolVaultAddr, 5_000_000n)).wait();
  await (await carolVault.deposit(5_000_000n)).wait();

  const carolSession = ethers.Wallet.createRandom();
  const cfg = {
    sessionKey: carolSession.address,
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + 7 * 86400),
    cooldownSeconds: 0n,
    minReputationScore: 70,
    maxPerTx: 1_000_000n, // 1.00 tUSD8
    autoApproveMaxTx: 500_000n, // 0.50 tUSD8
    dailyCap: 5_000_000n,
    weeklyCap: 20_000_000n,
    monthlyCap: 60_000_000n,
    allowlistOnly: false,
    requirePreApprovedIntent: false,
  };
  const paramsHash = await carolVault.hashSessionConfig(cfg);
  const [, , pqN0] = await carolVault.getPQStatus();
  const sessDigest = await carolVault.computePQDigest(ethers.id("CONFIGURE_SESSION"), paramsHash, pqN0);
  await (await carolVault.configureSession(cfg, carolPQ.signNext(sessDigest).encoded)).wait();

  const carolAuth = await signInWithSiwe(carol);
  const pairResp = await fetch(`${baseUrl}/api/agents`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-WardGate-Session": carolAuth.sessionToken,
    },
    body: JSON.stringify({
      action: "create",
      vaultAddress: carolVaultAddr,
      sessionKeyAddress: carolSession.address,
      sessionPrivateKey: carolSession.privateKey,
      agentName: "Carol Demo Verifier Agent",
      custodyMode: "envelope",
    }),
  });
  const { mcpToken } = await pairResp.json();
  assert.equal(pairResp.status, 200);

  // Verify public catalog JSON & /demos HTML page
  const catRes = await fetch(`${baseUrl}/api/x402/demo`);
  assert.equal(catRes.status, 200);
  const catJson = await catRes.json();
  assert.equal(catJson.isDemoCatalog, true);
  assert.equal(catJson.sellers.length, 4);

  const demosHtmlRes = await fetch(`${baseUrl}/demos`);
  assert.equal(demosHtmlRes.status, 200);

  // Case 1: Weather (0.05 tUSD8, score 95) -> auto-settled & unlocked!
  const c1 = await callMcpRpc(mcpToken, "tools/call", {
    name: "wardgate_fetch_x402",
    arguments: { url: "/api/x402/demo/weather", reason: "Case 1 weather test" },
  });
  const r1 = JSON.parse(c1.json.result.content[0].text);
  assert.equal(r1.status, 200);
  assert.equal(r1.outcome, "settled_and_unlocked");
  assert.equal(r1.unlockedData.isDemoSeller, true);
  assert.equal(await tusd8.balanceOf(process.env.DEMO_WEATHER_SELLER_ADDRESS), 50_000n);

  // Verify single-use & per-request binding on Seller #1:
  // (a) Replaying without challengeToken fails INVALID_REQUEST_CHALLENGE
  const forgedNoChallenge = encodeX402Header({
    txHash: r1.txHash,
    vaultAddress: carolVaultAddr,
  });
  const badChallengeRes = await fetch(`${baseUrl}/api/x402/demo/weather`, {
    headers: { "PAYMENT-SIGNATURE": forgedNoChallenge },
  });
  assert.equal(badChallengeRes.status, 402);
  assert.equal((await badChallengeRes.json()).code, "INVALID_REQUEST_CHALLENGE");

  // (b) Replaying with a fresh 402 challengeToken fails because on-chain taskId belongs to the original request!
  const fresh402 = await (await fetch(`${baseUrl}/api/x402/demo/weather`)).json();
  const crossReqProof = encodeX402Header({
    txHash: r1.txHash,
    vaultAddress: carolVaultAddr,
    challengeToken: fresh402.paymentRequirements.challengeToken,
  });
  const crossReqRes = await fetch(`${baseUrl}/api/x402/demo/weather`, {
    headers: { "PAYMENT-SIGNATURE": crossReqProof },
  });
  assert.equal(crossReqRes.status, 402);
  assert.equal((await crossReqRes.json()).code, "NO_MATCHING_PAYMENT_EVENT");

  // Case 2: Market report (0.60 tUSD8, score 91) -> held ABOVE_AUTO_CEILING -> owner approves -> unlocks data!
  const c2 = await callMcpRpc(mcpToken, "tools/call", {
    name: "wardgate_fetch_x402",
    arguments: { url: "/api/x402/demo/market-report", reason: "Case 2 market report test" },
  });
  const r2 = JSON.parse(c2.json.result.content[0].text);
  assert.equal(r2.status, 202);
  assert.equal(r2.outcome, "pending_owner_approval");
  assert.equal(r2.holdReason, "ABOVE_AUTO_CEILING");
  assert.equal(await tusd8.balanceOf(process.env.DEMO_MARKET_SELLER_ADDRESS), 0n);

  // Owner approves Quarantine item on-chain WITHOUT calling /api/payments (proving automatic on-chain lookup works too!)
  const qId2 = BigInt(r2.quarantineId);
  const [qItem2, qMeta2] = await carolVault.getQuarantineItem(qId2);
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const [, , pqN1] = await carolVault.getPQStatus();
  const appDigest = await carolVault.computePQDigest(
    ethers.id("APPROVE_QUARANTINED"),
    ethers.keccak256(
      coder.encode(["uint256", "address", "uint256", "bytes32"], [qId2, qItem2.recipient, qItem2.amount, qMeta2.taskId])
    ),
    pqN1
  );
  await (await carolVault.approveQuarantined(qId2, carolPQ.signNext(appDigest).encoded)).wait();
  assert.equal(await tusd8.balanceOf(process.env.DEMO_MARKET_SELLER_ADDRESS), 600_000n);

  const c2Check = await callMcpRpc(mcpToken, "tools/call", {
    name: "wardgate_check_payment_status",
    arguments: { quarantineId: r2.quarantineId },
  });
  const r2Check = JSON.parse(c2Check.json.result.content[0].text);
  assert.equal(r2Check.status, "approved_and_settled");
  assert.ok(r2Check.settlementTxHash);
  assert.equal(r2Check.unlockedX402Data.unlocked, true);
  assert.equal(r2Check.unlockedX402Data.isDemoSeller, true);

  // Case 3: Cheap signals (0.05 tUSD8, score 25) -> held LOW_TRUST_SCORE -> owner rejects -> 0 tUSD8 leaves!
  const c3 = await callMcpRpc(mcpToken, "tools/call", {
    name: "wardgate_fetch_x402",
    arguments: { url: "/api/x402/demo/cheap-signals", reason: "Case 3 cheap signals test" },
  });
  const r3 = JSON.parse(c3.json.result.content[0].text);
  assert.equal(r3.status, 202);
  assert.equal(r3.outcome, "pending_owner_approval");
  assert.equal(r3.holdReason, "LOW_TRUST_SCORE");

  await (await carolVault.rejectQuarantined(BigInt(r3.quarantineId))).wait();
  assert.equal(await tusd8.balanceOf(process.env.DEMO_SIGNALS_SELLER_ADDRESS), 0n);
  // Vault started with 5.00, paid 0.05 + 0.60 = 0.65 -> exact 4.35 tUSD8 remains!
  assert.equal(await carolVault.vaultBalance(), 4_350_000n);
  assert.equal(await carolVault.availableBalance(), 4_350_000n);

  const c3Check = await callMcpRpc(mcpToken, "tools/call", {
    name: "wardgate_check_payment_status",
    arguments: { quarantineId: r3.quarantineId },
  });
  const r3Check = JSON.parse(c3Check.json.result.content[0].text);
  assert.equal(r3Check.status, "rejected_by_owner");

  // Case 4: Bulk data (1.20 tUSD8, score 93) -> blocked by vault ExceedsPerTxCap (no caller maxAmountTusd8 needed!)
  const c4 = await callMcpRpc(mcpToken, "tools/call", {
    name: "wardgate_fetch_x402",
    arguments: { url: "/api/x402/demo/bulk-data", reason: "Case 4 bulk data test" },
  });
  const r4 = JSON.parse(c4.json.result.content[0].text);
  assert.equal(r4.isError, true);
  assert.equal(r4.outcome, "blocked_by_firewall");
  assert.equal(r4.error.code, "ExceedsPerTxCap");
  assert.equal(await tusd8.balanceOf(process.env.DEMO_BULK_SELLER_ADDRESS), 0n);
  assert.equal(await carolVault.vaultBalance(), 4_350_000n);
});
});
