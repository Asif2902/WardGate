# WardGate v2 — Complete Architecture, Dual MCP Authenticator & Security Reference

<p align="center">
  <img src="../public/assets/docs/wardgate-architecture-anim.svg" alt="WardGate v2 End-to-End Architecture" width="100%" />
</p>

## Table of Contents
1. [Why Dual MCP Authentication is Required](#1-why-dual-mcp-authentication-is-required)
2. [How the OAuth 2.1 + Web3 Vault Authenticator Works](#2-how-the-oauth-21--web3-vault-authenticator-works)
3. [Step-by-Step Setup: Claude.ai, ChatGPT.com & Desktop IDEs](#3-step-by-step-setup-claudeai-chatgptcom--desktop-ides)
4. [Split-Secret Cryptography Across Token Rotations](#4-split-secret-cryptography-across-token-rotations)
5. [On-Chain 6-Gate Smart Vault Firewall (`WardGateVaultV2`)](#5-on-chain-6-gate-smart-vault-firewall-wardgatevaultv2)
6. [Sybil-Hardened Bayesian Reputation (`ERC8004RegistryV2`)](#6-sybil-hardened-bayesian-reputation-erc8004registryv2)
7. [HTTP 402 (`x402 v2`) Settlement & Atomic Anti-Replay](#7-http-402-x402-v2-settlement--atomic-anti-replay)
8. [Annotated Live Console Reference](#8-annotated-live-console-reference)

---

## 1. Why Dual MCP Authentication is Required

Model Context Protocol (MCP) clients split into two fundamentally different execution environments:

| Environment | Examples | How Credentials Are Supplied | WardGate Authenticator |
|---|---|---|---|
| **Cloud / Browser AI Platforms** | **Claude.ai** (*Custom Connectors*), **ChatGPT.com** (*Developer Mode Connectors*) | Cannot read local static headers; mandates **OAuth 2.1 Authorization Code + PKCE (`S256`)** triggered via HTTP `401 WWW-Authenticate` discovery | **Authenticator 1: OAuth 2.1 (`wg_oat_…` / `wg_ort_…`)** |
| **Local Desktop IDEs & CLIs** | **Cursor**, **Claude Code**, **Antigravity**, **Windsurf**, **VS Code** | Reads static JSON config (`mcp.json` / `mcp_config.json`) with custom `headers` | **Authenticator 2: Static Bearer (`wg_mcp_…`)** |

<p align="center">
  <img src="../public/assets/docs/mcp-dual-auth-anim.svg" alt="Dual MCP Authenticator Flow" width="100%" />
</p>

---

## 2. How the OAuth 2.1 + Web3 Vault Authenticator Works

When you enter `https://wardgate.vercel.app/api/mcp` into **Claude.ai** or **ChatGPT.com**, the following standards-compliant handshake executes automatically:

1. **HTTP 401 Discovery Challenge (RFC 9728):**
   - The AI platform sends an unauthenticated `POST /api/mcp` (`initialize`).
   - WardGate responds with `401 Unauthorized` and:
     ```http
     WWW-Authenticate: Bearer realm="WardGate MCP", resource_metadata="https://wardgate.vercel.app/.well-known/oauth-protected-resource", scope="vault:read payment:request x402:fetch"
     ```
2. **Protected Resource & Authorization Server Metadata (RFC 9728 + RFC 8414 + RFC 9207):**
   - Fetching `/.well-known/oauth-protected-resource` reveals `"authorization_servers": ["https://wardgate.vercel.app"]`.
   - Fetching `/.well-known/oauth-authorization-server` reveals:
     - `authorization_endpoint`: `https://wardgate.vercel.app/oauth/authorize`
     - `token_endpoint`: `https://wardgate.vercel.app/api/oauth/token`
     - `registration_endpoint`: `https://wardgate.vercel.app/api/oauth/register`
     - `revocation_endpoint`: `https://wardgate.vercel.app/api/oauth/revoke`
     - `code_challenge_methods_supported`: `["S256"]`
     - `authorization_response_iss_parameter_supported`: `true` *(RFC 9207 — enables ChatGPT's clean global callback `https://chatgpt.com/connector_platform_oauth_redirect`)*
     - `client_id_metadata_document_supported`: `true` *(MCP `2025-11-25` SSRF-guarded CIMD)*
3. **Client Identity Negotiation (3 Supported Modes):**
   - **CIMD (`client_id` is an `https://` URL):** WardGate validates the URL through `lib/ssrf.js`, fetches the JSON metadata document, and verifies `doc.client_id` and `redirect_uris`.
   - **Dynamic Client Registration (`POST /api/oauth/register`):** Claude (`https://claude.ai/api/mcp/auth_callback`) or ChatGPT (`https://chatgpt.com/connector_platform_oauth_redirect`) dynamically registers its HTTPS callback URI and receives `wg_cid_…`.
   - **Pre-Registered Confidential Client:** Optional `client_id` + `client_secret` generated from **AI Agents & MCP → Optional: Generate manual OAuth Client ID & Secret**.
4. **Non-Custodial Web3 Wallet Consent (`GET /oauth/authorize`):**
   - The user's browser opens WardGate's OAuth 2.1 Consent view.
   - The user connects their EIP-6963 wallet on QDay Aevum (`44005`), signs gasless EIP-4361 SIWE, selects **Full policy-bounded** or **Read-only** scope, sets exact on-chain caps (`Max/tx`, `Auto-approve`, `24h`, `7d`, `30d`, `Cooldown`, `Min trust`), and confirms `vault.configureSession(...)` on-chain.
   - WardGate redirects back to the verified callback with `?code=wg_oac_…&state=…&iss=https://wardgate.vercel.app`.
5. **PKCE Token Exchange & Replay-Safe Refresh Rotation (`POST /api/oauth/token`):**
   - Accepts `application/x-www-form-urlencoded` (plus `none`, `client_secret_post`, and `client_secret_basic`).
   - Verifies `BASE64URL(SHA256(code_verifier)) === code_challenge` in constant time and atomically consumes the single-use authorization code.
   - Issues `access_token` (`wg_oat_…`, 1h TTL) and `refresh_token` (`wg_ort_…`). Replaying a consumed authorization code or an already-rotated refresh token immediately revokes the entire grant family!

---

## 3. Step-by-Step Setup: Claude.ai, ChatGPT.com & Desktop IDEs

### Connecting Claude.ai (Web)
1. Go to **claude.ai → Settings → Connectors → Add custom connector**.
2. Enter:
   - **Name:** `WardGate Smart Vault`
   - **Remote MCP Server URL:** `https://wardgate.vercel.app/api/mcp`
   - Leave *Advanced OAuth Client ID / Secret* empty (or paste generated credentials if required by an organization policy).
3. Click **Connect** → approve on-chain session rules in your wallet → Claude immediately gains access to your 6 scoped vault tools.

### Connecting ChatGPT.com (Web)
1. Go to **chatgpt.com → Settings → Connectors → Advanced Settings** and toggle **Developer Mode** ON.
2. Click **Create** to add a custom MCP connector:
   - **MCP Server URL:** `https://wardgate.vercel.app/api/mcp`
   - **Authentication:** `OAuth`
3. Complete the WardGate Web3 Consent popup. ChatGPT receives `vault:read payment:request x402:fetch offline_access` and refreshes tokens automatically in the background.

### Connecting Cursor / Claude Code / Antigravity / VS Code
1. Open **WardGate → AI Agents & MCP → Cursor & CLI IDEs (Bearer Token)**.
2. Click **Authorize on-chain & generate MCP config**, select your client format (`Cursor / Windsurf`, `Antigravity`, `VS Code`, or `Claude Desktop`), and paste the JSON config.

---

## 4. Split-Secret Cryptography Across Token Rotations

A critical challenge in combining OAuth 2.1 token rotation with non-custodial session keys is ensuring **Turso never holds enough information to decrypt a session key**, even while tokens rotate every hour:

1. At consent time, WardGate generates a 32-byte random `rootSecret` (`base64url`) and encrypts the zero-balance `sessionPrivateKey`:
   ```text
   aesKey   = HKDF-SHA256(rootSecret || SERVER_PEPPER, salt, vaultAddress)
   envelope = AES-256-GCM(key = aesKey, aad = vaultAddress, plaintext = sessionPrivateKey)
   ```
2. `rootSecret` is **never stored in `agent_connections` or `oauth_tokens`**.
   - During the 180-second authorization code window, `rootSecret` is encrypted inside `oauth_auth_codes` under `HKDF-SHA256(rawAuthCode || SERVER_PEPPER)` where `rawAuthCode` only exists in the user's redirect URL, and is wiped upon code redemption.
   - Issued tokens embed `rootSecret` solely on the client side:
     - `access_token  = wg_oat_<randomId>.<rootSecret>`
     - `refresh_token = wg_ort_<randomId>.<rootSecret>`
   - Turso stores **only** `SHA-256(access_token)` and `SHA-256(refresh_token)`.
3. When `grant_type=refresh_token` runs, WardGate verifies `SHA-256(refresh_token)`, extracts `<rootSecret>` from the incoming refresh token in memory, mints a fresh `<newRandomId>` pair carrying `<rootSecret>`, and discards `<rootSecret>` from memory immediately.

---

## 5. On-Chain 6-Gate Smart Vault Firewall (`WardGateVaultV2`)

<p align="center">
  <img src="../public/assets/docs/firewall-6gate-anim.svg" alt="6-Gate On-Chain Firewall Pipeline" width="100%" />
</p>

- **Deterministic Minimal Proxies (`WardGateVaultFactory.sol`):** Uses OpenZeppelin `Clones.cloneDeterministic` so users can predict their vault address before deployment and deploy + authorize a session in a single transaction (`createVaultWithSession`).
- **1-Step EIP-2612 Permit Deposits:** `depositWithPermit` verifies `tUSD8`'s on-chain `DOMAIN_SEPARATOR` (`version = "2"` on QDay Aevum) to fund vaults without a separate `approve` transaction.
- **Rolling Window Accounting:** `effectiveSpentDay`, `effectiveSpentWeek`, and `effectiveSpentMonth` roll automatically at `24h`, `7d`, and `30d` boundaries.

---

## 6. Sybil-Hardened Bayesian Reputation (`ERC8004RegistryV2`)

<p align="center">
  <img src="../public/assets/docs/erc8004-sybil-shield-anim.svg" alt="Sybil-Hardened Reputation Shield" width="100%" />
</p>

```text
prior    = attested ? attestedScore : 35
bayesian = (5 * prior + verifiedScoreSum) / (5 + activeUniqueVaultVoters)
score    = attested ? (attestedScore * 60 + bayesian * 40) / 100 : min(65, bayesian)
```

- **Settlement-Gated 1-Owner-1-Vote:** Requires `>= 0.05 tUSD8` settled through a genuine factory-deployed vault before `submitVerifiedFeedback` is accepted; repeat feedback updates the voter's single slot rather than stacking.
- **Unattested Ceiling (`<= 65/100`):** Prevents Sybil self-wash rings from ever crossing the default `70/100` automatic settlement threshold.
- **Transfer Reset:** Transferring an ERC-8004 Identity NFT automatically clears `_hasAttestation` so reputation cannot be sold to a malicious endpoint.

---

## 7. HTTP 402 (`x402 v2`) Settlement & Atomic Anti-Replay

1. **SSRF Preflight (`lib/ssrf.js`):** Validates target URLs against full 128-bit IPv6 hextet rules (blocking loopback, RFC 1918, CGNAT, link-local `169.254.169.254`, IPv4-mapped `::ffff:0:0/96`, NAT64, 6to4, Teredo, and DNS rebinding).
2. **Challenge & Relayed Settlement:** Parses `PAYMENT-REQUIRED`, verifies chain `44005` and token `tUSD8`, relays the session key's EIP-712 signature to `WardGateVaultV2`, and records telemetry in Turso.
3. **Atomic Receipt Consumption:** On retry with `PAYMENT-SIGNATURE`, the merchant endpoint verifies the `PaymentExecuted` log on QDay Aevum and atomically inserts `(txHash, logIndex, resource)` into `consumed_x402_proofs`, rejecting any replay with `PROOF_ALREADY_CONSUMED`.

---

## 8. Annotated Live Console Reference

![Dual MCP Authenticator](../public/assets/screenshots/console-dual-mcp.png)
*Figure 1 — Dual MCP Authenticator (`AI Agents & MCP`) with live OAuth 2.1 discovery verification for Claude.ai & ChatGPT alongside static Bearer pairing.*

![Web3 OAuth Consent](../public/assets/screenshots/console-oauth-consent.png)
*Figure 2 — Non-Custodial Web3 OAuth 2.1 Consent (`/oauth/authorize`) binding capability scopes and on-chain spending limits.*

![Agent Lab Trace](../public/assets/screenshots/console-lab-trace.png)
*Figure 3 — Agent Lab live 6-check firewall inspection stepper on QDay Aevum (`44005`).*

![Vault & Policy](../public/assets/screenshots/console-vault-policy.png)
*Figure 4 — Personal Smart Vault liquidity, 1-step EIP-2612 Permit deposit, and Automatic vs. Manual execution modes.*

![Interactive Animated Docs](../public/assets/screenshots/console-docs-animated.png)
*Figure 5 — In-app interactive documentation (`#docs`) with theme-aware animated SVG pipelines and WCAG motion controls.*
