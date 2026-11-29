<div align="center">
  <img src="public/assets/wardgate-logo.jpg" alt="WardGate Logo" width="108" height="108" />
  <h1>WardGate v2</h1>
  <p><strong>Multi-User Non-Custodial AI Payment Firewall, Sybil-Hardened ERC-8004 Registry &amp; Streamable HTTP MCP Gateway.</strong></p>
  <p>
    <strong>QDay Aevum Testnet (Chain ID <code>44005</code> / <code>0xABE5</code>)</strong> ·
    <strong><code>tUSD8</code> (6-Decimal ERC-20 + EIP-2612 Permit)</strong> ·
    <strong>EIP-1167 Personal Smart Vaults</strong> ·
    <strong>MCP (<code>2025-03-26</code>) &amp; HTTP 402 (<code>x402</code>)</strong>
  </p>
</div>

---

## Overview

**WardGate v2** is a multi-user, non-custodial smart vault firewall and **Model Context Protocol (MCP)** payment gateway deployed live on the **QDay Aevum Testnet (`44005`)**. Any user can connect a desktop Web3 wallet (EIP-6963 multi-wallet discovery) directly in the browser—with zero self-hosting or CLI downloads—deploy their own isolated EIP-1167 smart vault (`~62k` gas), deposit and withdraw `tUSD8` (with 1-step EIP-2612 `Permit`), configure granular rolling spending limits and payment modes, and pair compatible AI agents (Claude Desktop, Cursor, Windsurf, VS Code, or custom MCP clients) without ever exposing their main wallet private keys.

---

## Core Architecture

```mermaid
flowchart LR
    User["User Web3 Wallet (EIP-6963 / ERC-1271)"] -->|createVault / depositWithPermit / setPaymentMode / approveQuarantined| Factory["WardGateVaultFactory + Isolated WardGateVaultV2 Clone"]
    MCP["AI Agent (Cursor / Claude / Custom MCP)"] -->|Bearer wg_mcp_... -> POST /api/mcp| Server["Vercel Stateless MCP + Turso HTTP"]
    Server -->|HKDF(mcpToken + SERVER_PEPPER) -> EIP-712 Signature| Factory
    Factory -->|evaluateTrust / recordVerifiedSettlement| RegV2["ERC8004RegistryV2 (Sybil-Hardened)"]
    Factory -->|AUTOMATIC + Rules Pass: safeTransfer tUSD8| Merchant["API / Merchant"]
    Factory -->|MANUAL_APPROVAL or Score < Floor: Reserve Pending| Queue["On-Chain Pending Approval Queue"]
```

### 1. Multi-User Non-Custodial Isolation (`WardGateVaultFactory` + `WardGateVaultV2`)
- **Isolated EIP-1167 Clones:** Every user deploys a deterministic minimal-proxy smart vault (`Clones.cloneDeterministic`) owned exclusively by their wallet.
- **1-Step EIP-2612 `tUSD8` Deposits & Unreserved Withdrawals:** Supports gasless `Permit` signatures via `depositWithPermit(...)` alongside standard `deposit` and `withdraw` (protecting funds currently reserved in Pending Approvals).
- **Strict Tenant Isolation:** On-chain funds, session keys, allowlists/denylists, and events live in separate vault contracts; off-chain MCP metadata in Turso is gated by **EIP-4361 Sign-In With Ethereum (SIWE)** + live `vault.owner()` verification.

### 2. Multi-Window Spending Limits & Automated Rules
Each scoped agent session key enforces independent on-chain budgets in 6-decimal `tUSD8`:
- **Per-Payment Hard Cap (`maxPerTx`)** and **Auto-Approve Ceiling (`autoApproveMaxTx`)**.
- **Rolling Daily (`24h`), Weekly (`7d`), and Monthly (`30d`) Caps** (`0` = unlimited).
- **Cooldown Interval (`cooldownSeconds`)**, **Personal Allowlist / Denylist**, and optional single-use cryptographic `intentHash` binding.
- **Budget-Reserved Quarantine:** Pending items reserve window budget immediately on entry so spam cannot lock excess vault liquidity; `rejectQuarantined(qId)` refunds active window spend.

### 3. Dual Payment Execution Modes
- **Automatic Mode (`PaymentMode.AUTOMATIC`):** Payments settle immediately in `tUSD8` when they satisfy all active window limits, stay `<= autoApproveMaxTx`, and target an allowlisted or high-trust ERC-8004 counterparty (`score >= minReputationScore`). Low-trust or above-ceiling requests route to Pending Approvals.
- **Manual Approval Mode (`PaymentMode.MANUAL_APPROVAL`):** Every single payment request—regardless of counterparty trust score or allowlist status—remains pending on-chain (`QuarantineReason.MANUAL_MODE`) until the user explicitly clicks **Approve** or **Reject** on the website. The trust model never auto-executes in Manual mode.

### 4. Sybil-Hardened Reputation (`ERC8004RegistryV2`)
Remediates v1 reputation manipulation vectors:
- **Attested vs. Community Separation:** Client feedback can never overwrite auditor/protocol `attestedScore`.
- **Settlement-Verified 1-Owner-1-Vote:** Only vault owners with factory-recorded settlements (`>= 0.05 tUSD8`) can submit feedback (`submitVerifiedFeedback`), replacing rather than stacking repeat votes.
- **Bayesian Prior & Unattested Cap (`<= 65/100`):** Unattested counterparties are mathematically capped at `65/100` (below the default `70` auto-settlement floor), preventing Sybil self-wash attacks from unlocking automatic settlement.
- **Transfer Laundering Reset:** Transferring an ERC-8004 Identity NFT automatically clears its attestation.

### 5. Split-Secret Remote MCP (`/api/mcp`) & `x402` Anti-Replay
- **Streamable HTTP MCP (`2025-03-26`):** Exposes 6 tools at `POST /api/mcp` plus OAuth Protected Resource discovery (`/.well-known/oauth-protected-resource`):
  1. `wardgate_get_vault_status`
  2. `wardgate_check_counterparty_trust`
  3. `wardgate_fetch_x402` (SSRF-guarded automatic HTTP 402 challenge/settlement/retry)
  4. `wardgate_request_payment`
  5. `wardgate_check_payment_status` (auto-completes `x402` unlock once owner approves)
  6. `wardgate_list_payment_history`
- **Split-Secret Session Key Wrapping:** Ephemeral session keys hold **zero `tUSD8` and zero `tQDAY`**, signing gasless EIP-712 `AgentPaymentRequest` payloads relayed on-chain. In Remote HTTP MCP mode, the session key is encrypted with `HKDF-SHA256(mcpToken || SERVER_PEPPER, salt, vaultAddress)` (`AES-256-GCM`); Turso stores only `SHA-256(mcpToken)` and ciphertext. Self-custody local EIP-712 signing is also supported.
- **Atomic `x402` Receipt Anti-Replay:** Verified `(txHash, logIndex, resource)` proofs are atomically consumed in `consumed_x402_proofs`, blocking double-redemption (`PROOF_ALREADY_CONSUMED`).

---

## Live Deployment — QDay Aevum Testnet (`44005`)

| Component | Live Address | Deployment Tx / Block |
|---|---|---|
| **`WardGateVaultFactory` (V2 Multi-User)** | [`0xBbc7C81C07C9E75960aDAb5F6Ee94e639C24832b`](https://explorer-test.qday.info/address/0xBbc7C81C07C9E75960aDAb5F6Ee94e639C24832b) | [`0x59a095...574c87`](https://explorer-test.qday.info/tx/0x59a095d879a98dd5abe42243b4f830f3121bcd6ec33f601340a540e112574c87) (`#4436838`) |
| **`WardGateVaultV2` Implementation** | [`0x9e39A7e03a34B363debcd12F3472BD3e9eb82336`](https://explorer-test.qday.info/address/0x9e39A7e03a34B363debcd12F3472BD3e9eb82336) | [`0x157bb6...ee075a`](https://explorer-test.qday.info/tx/0x157bb66c5387aee7cff2040c49fbc563ce5a575fe3d65734bd7613e150ee075a) (`#4436835`) |
| **`ERC8004RegistryV2` (Sybil-Hardened)** | [`0x1826f4165e8Bc2363aeaDfA022be927266b36b1c`](https://explorer-test.qday.info/address/0x1826f4165e8Bc2363aeaDfA022be927266b36b1c) | [`0x29f2e6...3a6356`](https://explorer-test.qday.info/tx/0x29f2e649a63b59d96bb8d0e40203e8fb5c6f0011be61f8cbcfaaae2b203a6356) (`#4436832`) |
| **`tUSD8` Stablecoin (6 Decimals + EIP-2612 Permit)** | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) | Official Testnet Asset |
| **`Multicall3`** | [`0xcA11bde05977b3631167028862bE2a173976CA11`](https://explorer-test.qday.info/address/0xcA11bde05977b3631167028862bE2a173976CA11) | Canonical Batch Reader |
| **Testbed Attested Oracle (`92/100`)** | [`0xa344eBdb6BEe18fAdA8480772EEc90eaE1d08DBE`](https://explorer-test.qday.info/address/0xa344eBdb6BEe18fAdA8480772EEc90eaE1d08DBE) | Sandbox Reference (`/api/x402/trusted`) |
| **Testbed Unattested Endpoint (`35/100`, cap `<= 65`)** | [`0xeFeCBb8a0B85c91Ff5F270Da190ba984397F7fbf`](https://explorer-test.qday.info/address/0xeFeCBb8a0B85c91Ff5F270Da190ba984397F7fbf) | Sandbox Reference (`/api/x402/untrusted`) |
| **Legacy V1 `WardGateVault` / `ERC8004Registry`** | [`0x609A9D...2e31`](https://explorer-test.qday.info/address/0x609A9D897DB4c554a03d4304c8EF42b56ea32e31) · [`0xE3FdB0...5Ed7`](https://explorer-test.qday.info/address/0xE3FdB021493953C95F4c93bCCF83B762e4475Ed7) | Preserved V1 Reference |

---

## Production vs. Sandbox Transparency Matrix

| Feature / Component | Classification | Notes & Production Readiness |
|---|---|---|
| **`WardGateVaultFactory` & `WardGateVaultV2`** | **On-Chain Production** | Non-custodial EIP-1167 user vaults, 24h/7d/30d limits, Automatic/Manual modes, EIP-2612 permit, EIP-712 session sigs, and kill-switches. |
| **`ERC8004RegistryV2`** | **On-Chain Production** | Settlement-verified 1-owner-1-vote Bayesian scoring, unattested `<= 65` cap, and transfer attestation reset. |
| **SIWE Auth, Split-Secret MCP & Turso Index** | **Backend Production** | Stateless EIP-4361 SIWE, `HKDF + AES-256-GCM` key wrapping, SSRF protection, and atomic `x402` proof anti-replay. |
| **`/api/x402/trusted` & `/api/x402/untrusted`** | **Sandbox Testbed** | Real on-chain `x402` receipt verification, but serves synthetic reference oracle payloads for protocol testing (labeled **Sandbox Testbed** in UI). |
| **Agent Lab Prompt-Injection Simulator** | **Sandbox Testbed** | Controlled `100x` inflation, recipient hijack & cooldown probes in `Agent Lab` that halt at zero-gas `eth_call` preflight. |
| **Mainnet Hardening Roadmap** | **Pre-Mainnet Checklist** | External third-party Solidity audit, KMS-backed `RELAYER_PRIVATE_KEY` auto-topup monitor, and multi-auditor multisig governance on `ERC8004RegistryV2`. |

---

## Connecting AI Agents via Browser & MCP

1. **Connect Wallet & Deploy Personal Vault:** Open WardGate in your browser, connect MetaMask / Rabby / OKX via the EIP-6963 modal, and click **Create smart vault** (`~62k` gas on QDay Aevum `44005`).
2. **Fund Vault Liquidity:** Open **Vault & Policy**, enter an amount of `tUSD8`, and deposit in 1 step via EIP-2612 `Permit`.
3. **Pair MCP Agent in Browser:** Open **AI Agents & MCP**, set your per-payment, auto-approve, daily, weekly, and monthly limits, and click **Authorize on-chain & generate MCP config**.
4. **Copy One-Time MCP Config:** Paste the generated `mcpServers` JSON into `~/.cursor/mcp.json`, `claude_desktop_config.json`, Windsurf, or VS Code:
   ```json
   {
     "mcpServers": {
       "wardgate": {
         "url": "https://<your-domain>.vercel.app/api/mcp",
         "headers": {
           "Authorization": "Bearer wg_mcp_<your_scoped_token>"
         }
       }
     }
   }
   ```
5. **Instant Revocation:** Revoke any `wg_mcp_...` token off-chain in `<50ms` from **AI Agents & MCP**, or revoke session keys on-chain via `emergencyRevoke` / `emergencyRevokeAll`.

---

## Repository Structure

```text
WardGate/
├── api/                          # 8 Vercel Serverless Functions (Hobby-tier compliant)
│   ├── config.js                 # Network config, SIWE status & user vault discovery
│   ├── auth.js                   # EIP-4361 SIWE challenge, ERC-1271 check & session cookies
│   ├── agents.js                 # Multi-user vault indexing, split-secret MCP pairing & revoke
│   ├── payments.js               # Isolated vault activity & EIP-712 self-custody relayer
│   ├── mcp.js                    # Streamable HTTP MCP server (2025-03-26) + OAuth metadata
│   ├── agent/execute.js          # Authenticated Sandbox testbed executor
│   └── x402/{trusted,untrusted}.js
├── contracts/
│   ├── WardGateVaultV2.sol       # Isolated per-user EIP-1167 smart vault implementation
│   ├── WardGateVaultFactory.sol  # Deterministic minimal-proxy vault factory
│   ├── ERC8004RegistryV2.sol     # Sybil-hardened identity & settlement-verified reputation
│   ├── WardGateVault.sol         # Preserved v1 reference vault
│   └── ERC8004Registry.sol       # Preserved v1 reference registry
├── deployments/                  # Live QDay Aevum (44005) V1 & V2 deployment manifests
├── lib/                          # Chain, Turso/SQLite DB, SIWE, HKDF/GCM envelope, relayer, MCP, SSRF, x402
├── public/                       # Multi-user Web3 console (light/dark/auto theme, EIP-6963 modal, self-hosted fonts & ethers v6)
├── scripts/                      # V1 & V2 deploy scripts, ABI exporter & live verification
├── server/dev-server.js          # Local Vercel-equivalent HTTP server (`npm run dev`)
└── test/                         # 32 Hardhat contract tests + E2E MCP/SIWE/x402 protocol tests
```

---

## Quick Start & Vercel + Turso Deployment

```bash
npm install
cp .env.example .env
npm run compile
npm test               # 32 Hardhat Solidity tests (V1 + V2 isolation, windows, modes, Sybil defense)
npm run test:protocol  # End-to-end SIWE, split-secret envelope, SSRF, x402 anti-replay & MCP tests
npm run dev            # Launch http://127.0.0.1:3000
```

### Vercel Environment Variables
Configure the following in Vercel Project Settings (**never** upload `DEPLOYER_PRIVATE_KEY` to Vercel):
- `RPC_URL=https://rpc-test.qday.info`
- `CHAIN_ID=44005`
- `EXPLORER_URL=https://explorer-test.qday.info`
- `TUSD8_ADDRESS=0x456569838f1d43009A91ebA4263147Afd7233483`
- `MULTICALL3_ADDRESS=0xcA11bde05977b3631167028862bE2a173976CA11`
- `REGISTRY_V2_ADDRESS=0x1826f4165e8Bc2363aeaDfA022be927266b36b1c`
- `VAULT_V2_IMPLEMENTATION_ADDRESS=0x9e39A7e03a34B363debcd12F3472BD3e9eb82336`
- `VAULT_FACTORY_ADDRESS=0xBbc7C81C07C9E75960aDAb5F6Ee94e639C24832b`
- `TRUSTED_MERCHANT_ADDRESS=0xa344eBdb6BEe18fAdA8480772EEc90eaE1d08DBE`
- `UNTRUSTED_MERCHANT_ADDRESS=0xeFeCBb8a0B85c91Ff5F270Da190ba984397F7fbf`
- `ATTACKER_ADDRESS=0x909e3A28EcbE7760108E1EeEB3E3598dff1cc13d`
- `RELAYER_PRIVATE_KEY=<dedicated gas-only wallet funded with tQDAY, holding 0 tUSD8>`
- `SERVER_PEPPER=<random 32-byte hex secret: openssl rand -hex 32>`
- `SESSION_COOKIE_SECRET=<random 32-byte hex secret: openssl rand -hex 32>`
- `TURSO_DATABASE_URL=libsql://<your-db>.turso.io`
- `TURSO_AUTH_TOKEN=<your-turso-token>`
