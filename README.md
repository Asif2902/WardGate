<div align="center">
  <img src="public/assets/wardgate-logo.jpg" alt="WardGate Logo" width="108" height="108" />
  <h1>WardGate v2</h1>
  <p><strong>Multi-User Non-Custodial AI Payment Firewall, Sybil-Hardened ERC-8004 v2 Registry &amp; Dual-Auth Streamable HTTP MCP Gateway</strong></p>
  <p>
    <strong>QDay Aevum Testnet (Chain ID <code>44005</code> / <code>0xABE5</code>)</strong> ·
    <strong><code>tUSD8</code> (6-Decimal ERC-20 + EIP-2612 Permit)</strong> ·
    <strong>EIP-1167 Personal Smart Vaults</strong> ·
    <strong>MCP OAuth 2.1 (Claude.ai &amp; ChatGPT) + Bearer (Cursor &amp; CLI)</strong> ·
    <strong>HTTP 402 (<code>x402 v2</code>)</strong>
  </p>
  <p>
    <a href="https://wardgate.vercel.app/">Live Web Console</a> ·
    <a href="https://wardgate.vercel.app/#docs">Interactive Animated Docs</a> ·
    <a href="docs/ARCHITECTURE_AND_MCP_GUIDE.md">Complete Architecture &amp; OAuth 2.1 Guide</a> ·
    <a href="https://explorer-test.qday.info/address/0x6beD228Cf86dB52e787F0b4cdd8101B97Dcc3D6D">QDay Explorer</a>
  </p>
</div>

---

<p align="center">
  <img src="public/assets/docs/wardgate-architecture-anim.svg" alt="WardGate v2 Animated End-to-End Non-Custodial Architecture" width="100%" />
</p>

## What is WardGate v2?

**WardGate v2** is a multi-user, non-custodial smart-contract payment firewall and **Model Context Protocol (MCP)** gateway deployed live on the **QDay Aevum Testnet (`44005`)**.

Autonomous AI agents need to pay for paid APIs (`HTTP 402 / x402`), data feeds, and compute—but handing an LLM a raw wallet private key risks instant wallet drain from prompt injection, hallucinated recipients, Sybil-spoofed merchants, or infinite retry loops. WardGate solves this on-chain:

1. **Isolated EIP-1167 Personal Smart Vaults:** Every user deploys and owns a dedicated minimal-proxy smart vault (`~62k` gas) via `WardGateVaultFactory`. Funds (`tUSD8`), session rules, allowlists/denylists, and pending escrow queues are 100% isolated per user.
2. **Dual MCP Authenticator (`OAuth 2.1 + PKCE` & `Static Bearer`):**
   - **Web AI Hosts (`Claude.ai` & `ChatGPT.com`):** Full **OAuth 2.1 Authorization Code + PKCE (`S256`)** flow with RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, RFC 9207 `iss` Issuer Identification, Client ID Metadata Documents (`CIMD`), Dynamic Client Registration (`DCR`), Web3 wallet consent (`/oauth/authorize`), and replay-safe refresh token rotation (`wg_oat_…` / `wg_ort_…`).
   - **Desktop IDEs & CLIs (`Cursor`, `Claude Code`, `Antigravity`, `Windsurf`, `VS Code`):** 1-click static split-secret Bearer tokens (`Authorization: Bearer wg_mcp_…`).
3. **Zero-Balance EIP-712 Session Keys + Split-Secret Wrapping:** Agent session keys hold **0 `tUSD8` and 0 `tQDAY`**, signing gasless EIP-712 `AgentPaymentRequest` structs relayed on-chain. Session keys are wrapped with `HKDF-SHA256(clientSecretShare || SERVER_PEPPER, salt, vaultAddress)` (`AES-256-GCM`); Turso never stores plaintext tokens or plaintext private keys.
4. **4-Tier Rolling Budgets + Automatic vs. Manual Modes:** Enforces per-tx hard caps, auto-approve ceilings, cooldown intervals, and simultaneous **24h daily, 7d weekly, and 30d monthly** rolling limits.
5. **Sybil-Hardened `ERC8004RegistryV2`:** Separates auditor attestations from settlement-verified 1-owner-1-vote community reviews and mathematically caps unattested counterparties at `<= 65/100` (pausing safely in Quarantine below the default `70` floor).

---

## Dual MCP Authenticator — Connect Claude.ai, ChatGPT & IDEs

<p align="center">
  <img src="public/assets/docs/mcp-dual-auth-anim.svg" alt="Animated Dual MCP Authenticator Flow for Claude.ai, ChatGPT, and Desktop IDEs" width="100%" />
</p>

Web platforms (**Claude.ai** and **ChatGPT.com**) cannot read a local `mcp.json` static `Bearer` header—when connecting a remote MCP server, they challenge `POST /api/mcp`, inspect the `401 WWW-Authenticate` `resource_metadata` header, and run a browser-based **OAuth 2.1** flow. WardGate supports **both** authenticators on the exact same endpoint:

### Option A — Connect on Claude.ai Web (`OAuth 2.1`)
1. Open **Claude.ai → Settings → Connectors → Add custom connector**.
2. Set **Remote MCP Server URL** to:
   ```text
   https://wardgate.vercel.app/api/mcp
   ```
   *(Leave OAuth Client ID / Secret blank — WardGate negotiates automatically via Dynamic Client Registration & Client ID Metadata Documents onto `https://claude.ai/api/mcp/auth_callback`.)*
3. Click **Connect**. WardGate's **Web3 OAuth 2.1 Vault Consent** window (`/oauth/authorize`) opens in your browser.
4. Connect your wallet on QDay Aevum (`44005`), review or adjust your on-chain spending caps (`Max/tx`, `24h`, `7d`, `30d`), and click **Authorize on-chain & connect Claude Web**.

### Option B — Connect on ChatGPT.com Web (`OAuth 2.1` + RFC 9207)
1. Open **ChatGPT → Settings → Connectors → Advanced Settings** and enable **Developer Mode**.
2. Click **Create**, enter `https://wardgate.vercel.app/api/mcp`, and select **Authentication: OAuth** *(leave Client ID/Secret blank for automatic DCR, or generate optional confidential credentials in WardGate → AI Agents & MCP)*.
3. Because WardGate advertises `"authorization_response_iss_parameter_supported": true` (RFC 9207) and returns `iss` on every callback, ChatGPT uses its clean global callback `https://chatgpt.com/connector_platform_oauth_redirect` and automatically renews access via `offline_access` rotating refresh tokens.

### Option C — Connect Cursor, Claude Code, Antigravity, Windsurf or VS Code (`Bearer`)
1. Open **WardGate → AI Agents & MCP → Cursor & CLI IDEs (Bearer Token)**.
2. Set your session limits and click **Authorize on-chain & generate MCP config**.
3. Copy the one-time `mcpServers` JSON into `~/.cursor/mcp.json`, `mcp_config.json`, or `.vscode/mcp.json`:
   ```json
   {
     "mcpServers": {
       "wardgate": {
         "url": "https://wardgate.vercel.app/api/mcp",
         "headers": {
           "Authorization": "Bearer wg_mcp_<your_scoped_token>"
         }
       }
     }
   }
   ```

---

## Visual Console Walkthrough

| Dual MCP Authenticator (`AI Agents & MCP`) | Web3 OAuth 2.1 Consent (`/oauth/authorize`) |
|---|---|
| ![Dual MCP Authenticator](public/assets/screenshots/console-dual-mcp.png) | ![Web3 OAuth 2.1 Consent](public/assets/screenshots/console-oauth-consent.png) |
| **1. Dual Authenticator Hub:** Copy the Remote MCP URL for Claude.ai & ChatGPT OAuth 2.1, verify live RFC 9728/8414 discovery, or switch tabs for 1-click IDE Bearer configs. | **2. Non-Custodial OAuth 2.1 Consent:** Verifies the requesting platform callback origin, lets you grant full policy-bounded or read-only scopes, and configures on-chain session caps. |

| Agent Lab & 6-Check Firewall Trace | Vault & Policy (1-Step Permit + Execution Modes) |
|---|---|
| ![Agent Lab Firewall Trace](public/assets/screenshots/console-lab-trace.png) | ![Vault and Policy](public/assets/screenshots/console-vault-policy.png) |
| **3. Live x402 & Attack Simulator:** Test attested `x402` settlements, unattested quarantine holds, `100x` prompt-injection blocks, and cooldown breakers with real-time trace inspection. | **4. Personal Smart Vault Controls:** Deposit `tUSD8` in 1 step via EIP-2612 `Permit`, toggle **Automatic** vs. **Manual Approval** mode, and trigger `emergencyRevokeAll()`. |

---

## 6-Gate On-Chain Firewall & Sybil-Hardened Reputation

<p align="center">
  <img src="public/assets/docs/firewall-6gate-anim.svg" alt="WardGateVaultV2 6-Gate On-Chain Firewall Pipeline" width="100%" />
</p>

Every `executeAgentPayment` call inside `WardGateVaultV2.sol` runs 6 deterministic checks on QDay Aevum (`44005`):
1. **Session & Recipient Lists:** Verifies `sessionKey` is active and unexpired, rejects `denylistedRecipients`, and enforces `allowlistOnly` if enabled.
2. **Cooldown Rate Breaker:** Reverts rapid-fire agent loops via `CooldownActive(readyAt)` at zero-gas `eth_call` preflight before wasting gas.
3. **4-Tier Rolling Budgets:** Enforces `maxPerTx` plus simultaneous **24h (`dailyCap`), 7d (`weeklyCap`), and 30d (`monthlyCap`)** ceilings in 6-decimal `tUSD8`.
4. **Single-Use Task & Intent Lock:** Marks `usedTaskIds[taskId] = true` against replay and verifies `keccak256(abi.encode(taskId, recipient, amount))` when `requirePreApprovedIntent` is active.
5. **Execution Mode & `ERC8004RegistryV2` Routing:**
   - **`PaymentMode.MANUAL_APPROVAL`:** Holds **100%** of requests in on-chain Quarantine (`QuarantineReason.MANUAL_MODE`) until the owner clicks **Approve** or **Reject**.
   - **`PaymentMode.AUTOMATIC`:** Settles immediately only when `amount <= autoApproveMaxTx` and the counterparty is allowlisted or meets `minReputationScore` (`>= 70/100`).
6. **Solvency-Isolated Quarantine:** Held requests reserve window budget immediately on entry and isolate `reservedQuarantine` from `withdraw()`, refunding window spend if rejected.

<p align="center">
  <img src="public/assets/docs/erc8004-sybil-shield-anim.svg" alt="ERC8004RegistryV2 Sybil-Hardened Bayesian Reputation Shield" width="100%" />
</p>

---

## Live Deployment — QDay Aevum Testnet (`44005`)

| Component | Live Address | Deployment Tx / Block |
|---|---|---|
| **`WardGateVaultFactory` (V2 Multi-User + PQ)** | [`0x6beD228Cf86dB52e787F0b4cdd8101B97Dcc3D6D`](https://explorer-test.qday.info/address/0x6beD228Cf86dB52e787F0b4cdd8101B97Dcc3D6D) | [`0x173846...b0af69`](https://explorer-test.qday.info/tx/0x173846bf48ca6515ae74b94ca58eb4038f8a7d803f1079005b2754ee8eb0af69) (`#4775641`) |
| **`WardGateVaultV2` Implementation (ERC-1967 / UUPS)** | [`0xF53C849951A4a436199c3403EA84386D68a8C773`](https://explorer-test.qday.info/address/0xF53C849951A4a436199c3403EA84386D68a8C773) | [`0xb200bc...df8853`](https://explorer-test.qday.info/tx/0xb200bc4e9d64cd7d33312f60f390b53a3393451d8a610f2f879908a7b6df8853) (`#4775638`) |
| **`WotsMerkleVerifier` (On-Chain WOTS+/Merkle)** | [`0xeaa4421B37ddEC21a02c2D095E6AA6993463903e`](https://explorer-test.qday.info/address/0xeaa4421B37ddEC21a02c2D095E6AA6993463903e) | [`0xb7c85f...a21111`](https://explorer-test.qday.info/tx/0xb7c85fe439c9680040c7564a4fafc9fb36a729e53e798cdb15a7e7746aa21111) (`#4775628`) |
| **`WardGateVaultLib` (Policy & PQ Helper Library)** | [`0x0cc49e80e95AE8e039b206366d40C4C9d1C47cBF`](https://explorer-test.qday.info/address/0x0cc49e80e95AE8e039b206366d40C4C9d1C47cBF) | Linked Library (`evmVersion: shanghai`) |
| **`ERC8004RegistryV2` (Sybil-Hardened + PQ)** | [`0x16054611E7AE8985B58DdDf36F462feF55Eb4FC9`](https://explorer-test.qday.info/address/0x16054611E7AE8985B58DdDf36F462feF55Eb4FC9) | [`0xd265c4...b22676`](https://explorer-test.qday.info/tx/0xd265c41ae5de5007daedf7ab776a6c6b18c51925b691438c3cb62e2931b22676) (`#4775635`) |
| **`tUSD8` Stablecoin (6 Decimals + EIP-2612 Permit)** | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) | Official Testnet Asset |
| **`Multicall3`** | [`0xcA11bde05977b3631167028862bE2a173976CA11`](https://explorer-test.qday.info/address/0xcA11bde05977b3631167028862bE2a173976CA11) | Canonical Batch Reader |
| **Testbed Attested Oracle (`92/100`)** | [`0xa344eBdb6BEe18fAdA8480772EEc90eaE1d08DBE`](https://explorer-test.qday.info/address/0xa344eBdb6BEe18fAdA8480772EEc90eaE1d08DBE) | Sandbox Reference (`/api/x402/trusted`) |
| **Testbed Unattested Endpoint (`35/100`, cap `<= 65`)** | [`0xeFeCBb8a0B85c91Ff5F270Da190ba984397F7fbf`](https://explorer-test.qday.info/address/0xeFeCBb8a0B85c91Ff5F270Da190ba984397F7fbf) | Sandbox Reference (`/api/x402/untrusted`) |

---

## Streamable HTTP MCP Tools & OAuth 2.1 Endpoints

### MCP Tools (`POST /api/mcp`)
| Tool | Required Scope | Description |
|---|---|---|
| `wardgate_get_vault_status` | `vault:read` | Inspects `tUSD8` balances, `AUTOMATIC` vs `MANUAL_APPROVAL` mode, cooldown, and 24h/7d/30d caps. |
| `wardgate_check_counterparty_trust` | `vault:read` | Evaluates vault allowlist/denylist + `ERC8004RegistryV2` score to predict settle, hold, or revert. |
| `wardgate_fetch_x402` | `x402:fetch`, `payment:request` | SSRF-guarded HTTP 402 challenge, relayed EIP-712 vault settlement, and anti-replay proof unlock. |
| `wardgate_request_payment` | `payment:request` | Executes a policy-bounded `tUSD8` transfer or reserves it in Quarantine for owner approval. |
| `wardgate_check_payment_status` | `vault:read` | Checks a quarantined item's on-chain resolution and auto-completes `x402` unlock once approved. |
| `wardgate_list_payment_history` | `vault:read` | Lists recent isolated settlements, pending holds, and blocked attempts for the user's vault. |

### OAuth 2.1 & Discovery Endpoints
| Endpoint | Standard | Purpose |
|---|---|---|
| `GET /.well-known/oauth-protected-resource` | RFC 9728 | Points MCP clients (`Claude.ai`, `ChatGPT`) to WardGate's authorization server and supported scopes. |
| `GET /.well-known/oauth-authorization-server` | RFC 8414 / RFC 9207 | Publishes `/oauth/authorize`, `/api/oauth/token`, `/api/oauth/register`, PKCE `S256`, `iss`, and CIMD support. |
| `POST /api/oauth/register` | RFC 7591 | Dynamic Client Registration for HTTPS callbacks (`claude.ai`, `chatgpt.com`) and loopback CLIs. |
| `GET /oauth/authorize` | OAuth 2.1 + Web3 | Non-custodial Web3 wallet consent screen (EIP-6963 + SIWE + on-chain `configureSession`). |
| `POST /api/oauth/token` | OAuth 2.1 + PKCE | Exchanges `authorization_code` (`S256`) and rotates `refresh_token` (`wg_oat_…` / `wg_ort_…`) with replay revocation. |
| `POST /api/oauth/revoke` | RFC 7009 | Instantly revokes OAuth access/refresh grants and wipes split-secret session envelopes. |

---

## Repository Structure

```text
WardGate/
├── api/                          # 9 Vercel Serverless Functions (Hobby-tier compliant)
│   ├── config.js                 # Network config, SIWE status & user vault discovery
│   ├── auth.js                   # EIP-4361 SIWE challenge, ERC-1271 check & session cookies
│   ├── agents.js                 # Multi-user vault indexing, Bearer MCP pairing & revoke
│   ├── oauth.js                  # OAuth 2.1 metadata, DCR, CIMD, Web3 approve, PKCE token & refresh
│   ├── payments.js               # Isolated vault activity, verified resolutions & EIP-712 relayer
│   ├── mcp.js                    # Streamable HTTP MCP (2025-11-25..2024-11-05) + Dual Authenticator
│   ├── agent/execute.js          # Authenticated Sandbox testbed executor
│   └── x402/{trusted,untrusted}.js
├── contracts/
│   ├── WardGateVaultV2.sol       # Isolated per-user EIP-1167 smart vault implementation
│   ├── WardGateVaultFactory.sol  # Deterministic minimal-proxy vault factory
│   └── ERC8004RegistryV2.sol     # Sybil-hardened identity & settlement-verified Bayesian reputation
├── docs/
│   └── ARCHITECTURE_AND_MCP_GUIDE.md  # Deep-dive technical & OAuth 2.1 integration reference
├── lib/                          # Chain, Turso/SQLite DB, SIWE, Split-Secret HKDF/GCM, relayer, MCP, SSRF, x402
├── public/                       # Web3 console, OAuth 2.1 consent UI, animated SVG diagrams & live screenshots
├── scripts/                      # Deploy, upgrade, ABI exporter & live verification scripts
├── server/dev-server.js          # Local Vercel-equivalent HTTP server (`npm run dev`)
└── test/                         # 32 Hardhat Solidity tests + Full API / SIWE / OAuth 2.1 / MCP E2E suite
```

---

## Quick Start & Verification

```bash
npm install
cp .env.example .env
npm run compile
npm test               # 32 Hardhat Solidity tests (isolation, rolling windows, modes, Sybil defense)
npm run test:protocol  # End-to-end SIWE, OAuth 2.1 PKCE + Refresh Rotation, Bearer MCP, SSRF & x402 tests
npm run dev            # Launch http://127.0.0.1:3000
```

See [docs/ARCHITECTURE_AND_MCP_GUIDE.md](docs/ARCHITECTURE_AND_MCP_GUIDE.md) for the complete protocol deep dive, cryptographic key-wrapping proofs, and step-by-step Claude.ai / ChatGPT connector walkthroughs.
