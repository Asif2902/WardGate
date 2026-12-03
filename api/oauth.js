import crypto from "node:crypto";
import { ethers } from "ethers";
import { getAuthenticatedSession } from "../lib/auth.js";
import {
  getEnvConfig,
  getFactoryContract,
  getProvider,
  getVaultV2Contract,
} from "../lib/chain.js";
import {
  extractOAuthRootSecret,
  generateOAuthRootSecret,
  mintOAuthTokenPair,
  sha256Hex,
  unwrapSecretFromAuthCode,
  verifyPkceS256,
  wrapSecretForAuthCode,
  wrapSessionPrivateKey,
} from "../lib/crypto-envelope.js";
import {
  consumeOAuthAuthCode,
  createAgentConnection,
  createOAuthAuthCode,
  getOAuthClientById,
  issueOAuthTokenGrant,
  registerOAuthClient,
  revokeAgentConnectionInDb,
  revokeOAuthTokenByHash,
  rotateOAuthRefreshToken,
  upsertUserVault,
} from "../lib/db.js";
import { validateSafeX402Url } from "../lib/ssrf.js";

const PUBLIC_CLIENT_ID = "wardgate-mcp-public";
const ACCESS_TOKEN_TTL_SECONDS = 3600; // 1 hour (rotated seamlessly via refresh_token)
const AUTH_CODE_TTL_SECONDS = 180; // 3 minutes

const OFFICIAL_PLATFORM_CALLBACKS = new Set([
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect",
  "https://platform.openai.com/apps-manage/oauth",
]);

const SUPPORTED_SCOPES = [
  "vault:read",
  "payment:request",
  "x402:fetch",
  "mcp:tools",
  "offline_access",
];

function resolveBaseUrl(req) {
  const host =
    req.headers["x-forwarded-host"] ||
    req.headers.host ||
    `127.0.0.1:${process.env.PORT || 3000}`;
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = req.headers["x-forwarded-proto"] || (isLocal ? "http" : "https");
  return `${proto}://${host}`;
}

function applyOAuthCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, MCP-Protocol-Version, X-WardGate-Session"
  );
  res.setHeader("Cache-Control", "no-store, max-age=0");
  res.setHeader("Pragma", "no-cache");
}

async function parseOAuthBody(req) {
  const contentType = String(req.headers?.["content-type"] || "").toLowerCase();

  let rawText = null;
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      rawText = req.body.toString("utf8");
    } else if (typeof req.body === "string") {
      rawText = req.body;
    } else if (typeof req.body === "object") {
      return req.body;
    }
  } else {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    rawText = Buffer.concat(chunks).toString("utf8");
  }

  const trimmed = (rawText || "").trim();
  if (!trimmed) return {};

  if (contentType.includes("application/x-www-form-urlencoded")) {
    return Object.fromEntries(new URLSearchParams(trimmed).entries());
  }
  if (contentType.includes("application/json")) {
    return JSON.parse(trimmed);
  }

  // Fallback: detect JSON vs URL-encoded form body
  if (trimmed.startsWith("{")) {
    return JSON.parse(trimmed);
  }
  return Object.fromEntries(new URLSearchParams(trimmed).entries());
}

function extractClientCredentials(req, body = {}) {
  let clientId = body.client_id ? String(body.client_id).trim() : "";
  let clientSecret = body.client_secret ? String(body.client_secret) : "";
  let usedBasic = false;

  const authHeader = String(req.headers?.authorization || req.headers?.Authorization || "");
  if (authHeader.startsWith("Basic ")) {
    const b64 = authHeader.slice(6).trim();
    const decoded = Buffer.from(b64, "base64").toString("utf8");
    const colonIdx = decoded.indexOf(":");
    if (colonIdx !== -1) {
      usedBasic = true;
      const rawId = decoded.slice(0, colonIdx);
      const rawSec = decoded.slice(colonIdx + 1);
      try {
        clientId = decodeURIComponent(rawId);
        clientSecret = decodeURIComponent(rawSec);
      } catch {
        clientId = rawId;
        clientSecret = rawSec;
      }
    }
  }

  return { clientId, clientSecret, usedBasic };
}

function timingSafeHexEqual(hexA, hexB) {
  if (!hexA || !hexB || hexA.length !== hexB.length) return false;
  return crypto.timingSafeEqual(Buffer.from(hexA, "utf8"), Buffer.from(hexB, "utf8"));
}

export function isValidRedirectUri(uri) {
  if (!uri || typeof uri !== "string" || uri.length > 512) return false;
  let parsed;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.hash || parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  ) {
    return true;
  }
  return false;
}

function detectPlatformInfo(redirectUri, fallbackName = "MCP OAuth Client") {
  try {
    const u = new URL(redirectUri);
    const host = u.hostname.toLowerCase();
    if (host === "claude.ai" || host.endsWith(".claude.ai") || host === "claude.com" || host.endsWith(".claude.com")) {
      return {
        platform: "claude",
        badge: "Claude Web",
        displayName: fallbackName && fallbackName !== "MCP OAuth Client" ? fallbackName : "Claude (claude.ai)",
        origin: u.origin,
      };
    }
    if (
      host === "chatgpt.com" ||
      host.endsWith(".chatgpt.com") ||
      host === "openai.com" ||
      host.endsWith(".openai.com")
    ) {
      return {
        platform: "chatgpt",
        badge: "ChatGPT Web",
        displayName: fallbackName && fallbackName !== "MCP OAuth Client" ? fallbackName : "ChatGPT (chatgpt.com)",
        origin: u.origin,
      };
    }
    if (host === "localhost" || host === "127.0.0.1") {
      return {
        platform: "local",
        badge: "Local MCP Client",
        displayName: fallbackName,
        origin: u.origin,
      };
    }
    return {
      platform: "custom",
      badge: host,
      displayName: fallbackName,
      origin: u.origin,
    };
  } catch {
    return {
      platform: "custom",
      badge: "External MCP",
      displayName: fallbackName,
      origin: "",
    };
  }
}

async function fetchClientMetadataDocument(clientIdUrl) {
  let parsed;
  try {
    parsed = new URL(clientIdUrl);
  } catch {
    throw new Error("Invalid Client ID Metadata Document URL.");
  }

  if (parsed.hash || parsed.username || parsed.password || parsed.pathname === "/") {
    throw new Error("Client ID Metadata Document must be an HTTPS URL with a non-root path and no fragment.");
  }

  const isLocalLoopbackTest =
    process.env.VERCEL !== "1" &&
    process.env.NODE_ENV !== "production" &&
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");

  const safeUrl = isLocalLoopbackTest
    ? parsed.toString()
    : await validateSafeX402Url(clientIdUrl, null);

  const res = await fetch(safeUrl, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Client ID Metadata Document (HTTP ${res.status}).`);
  }

  const text = await res.text();
  if (text.length > 65536) {
    throw new Error("Client ID Metadata Document exceeds 64 KB limit.");
  }
  const doc = JSON.parse(text);
  if (!doc || typeof doc !== "object" || doc.client_id !== clientIdUrl) {
    throw new Error("Client ID Metadata Document client_id mismatch.");
  }
  if (!Array.isArray(doc.redirect_uris) || doc.redirect_uris.length === 0) {
    throw new Error("Client ID Metadata Document missing redirect_uris.");
  }
  return {
    clientId: clientIdUrl,
    clientSecretHash: null,
    clientName: String(doc.client_name || parsed.hostname).slice(0, 120),
    redirectUris: doc.redirect_uris.filter((u) => isValidRedirectUri(u)),
    tokenEndpointAuthMethod: "none",
    source: "cimd",
  };
}

async function resolveVerifiedClient(clientId, redirectUri = null) {
  if (!clientId || typeof clientId !== "string") {
    return { ok: false, error: "invalid_client", errorDescription: "client_id is required." };
  }

  let client = null;

  // 1. Built-in Public Client for pre-configured Claude.ai / ChatGPT connectors
  if (clientId === PUBLIC_CLIENT_ID) {
    client = {
      clientId: PUBLIC_CLIENT_ID,
      clientSecretHash: null,
      clientName: "MCP OAuth Client",
      redirectUris: Array.from(OFFICIAL_PLATFORM_CALLBACKS),
      tokenEndpointAuthMethod: "none",
      source: "builtin",
    };
  } else if (/^https?:\/\//i.test(clientId)) {
    // 2. MCP 2025-11-25 Client ID Metadata Document (CIMD)
    try {
      client = await fetchClientMetadataDocument(clientId);
    } catch (err) {
      return {
        ok: false,
        error: "invalid_client",
        errorDescription: err.message || "Unable to verify Client ID Metadata Document.",
      };
    }
  } else {
    // 3. RFC 7591 Dynamically Registered or User-Generated OAuth Client
    const dbClient = await getOAuthClientById(clientId);
    if (!dbClient) {
      return {
        ok: false,
        error: "invalid_client",
        errorDescription: "Unknown OAuth client_id. Re-register via /api/oauth/register.",
      };
    }
    client = { ...dbClient, source: "dcr" };
  }

  if (redirectUri !== null) {
    if (!isValidRedirectUri(redirectUri) || !client.redirectUris.includes(redirectUri)) {
      return {
        ok: false,
        error: "invalid_request",
        errorDescription: "redirect_uri does not match any registered callback URI for this client.",
      };
    }
  }

  return { ok: true, client };
}

function validateResourceIndicator(rawResource, baseUrl) {
  if (!rawResource) {
    return { ok: true, resource: `${baseUrl}/api/mcp` };
  }
  let parsed;
  try {
    parsed = new URL(String(rawResource).trim());
  } catch {
    return { ok: false, error: "invalid_target", errorDescription: "Malformed resource URI." };
  }
  const base = new URL(baseUrl);
  const cleanPath = parsed.pathname.replace(/\/+$/, "") || "/";
  if (
    parsed.origin.toLowerCase() !== base.origin.toLowerCase() ||
    !["/", "/api/mcp", "/mcp"].includes(cleanPath)
  ) {
    return {
      ok: false,
      error: "invalid_target",
      errorDescription: `Resource must target ${baseUrl}/api/mcp.`,
    };
  }
  return { ok: true, resource: `${baseUrl}${cleanPath === "/" ? "/api/mcp" : cleanPath}` };
}

function resolveGrantedScopes(requestedScopeStr, selectedMode = "full") {
  const tokens = String(requestedScopeStr || "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const vaultScopes =
    selectedMode === "readonly"
      ? ["vault:read"]
      : ["vault:read", "payment:request", "x402:fetch"];

  const oauthScopeSet = new Set(vaultScopes);
  if (tokens.includes("mcp:tools")) oauthScopeSet.add("mcp:tools");
  if (tokens.includes("offline_access")) oauthScopeSet.add("offline_access");

  return {
    vaultScopes,
    oauthScopeString: Array.from(oauthScopeSet).join(" "),
  };
}

function buildAuthRedirectUrl(redirectUri, params, issuer) {
  const target = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") {
      target.searchParams.set(k, String(v));
    }
  }
  target.searchParams.set("iss", issuer);
  return target.toString();
}

function detectEndpoint(req) {
  const q = String(req.query?.endpoint || "").trim().toLowerCase();
  if (q) return q;
  const urlPath = String(req.url || "").split("?")[0].toLowerCase();
  if (
    urlPath.includes("oauth-authorization-server") ||
    urlPath.includes("openid-configuration")
  ) {
    return "metadata";
  }
  if (urlPath.endsWith("/register")) return "register";
  if (urlPath.endsWith("/token")) return "token";
  if (urlPath.endsWith("/revoke")) return "revoke";
  if (urlPath.endsWith("/client-info")) return "client-info";
  if (urlPath.endsWith("/approve")) return "approve";
  return "metadata";
}

export default async function handler(req, res) {
  applyOAuthCors(res);
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  const baseUrl = resolveBaseUrl(req);
  const endpoint = detectEndpoint(req);

  try {
    // =========================================================================
    // 1. RFC 8414 / OpenID / MCP OAuth 2.1 Authorization Server Metadata
    // =========================================================================
    if (endpoint === "metadata") {
      if (req.method !== "GET") {
        return res.status(405).json({ error: "method_not_allowed" });
      }
      return res.status(200).json({
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/oauth/authorize`,
        token_endpoint: `${baseUrl}/api/oauth/token`,
        registration_endpoint: `${baseUrl}/api/oauth/register`,
        revocation_endpoint: `${baseUrl}/api/oauth/revoke`,
        response_types_supported: ["code"],
        response_modes_supported: ["query"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [
          "none",
          "client_secret_post",
          "client_secret_basic",
        ],
        revocation_endpoint_auth_methods_supported: [
          "none",
          "client_secret_post",
          "client_secret_basic",
        ],
        scopes_supported: SUPPORTED_SCOPES,
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true,
        service_documentation: `${baseUrl}/#docs`,
      });
    }

    // =========================================================================
    // 2. RFC 7591 Dynamic Client Registration (Claude.ai / ChatGPT / CLI)
    // =========================================================================
    if (endpoint === "register") {
      if (req.method !== "POST") {
        return res.status(405).json({ error: "method_not_allowed" });
      }
      let body;
      try {
        body = await parseOAuthBody(req);
      } catch {
        return res.status(400).json({
          error: "invalid_client_metadata",
          error_description: "Request body must be valid JSON.",
        });
      }

      const rawUris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
      if (rawUris.length === 0 || rawUris.length > 12) {
        return res.status(400).json({
          error: "invalid_redirect_uri",
          error_description: "redirect_uris must be a non-empty array (max 12 URIs).",
        });
      }

      const redirectUris = [];
      for (const u of rawUris) {
        if (!isValidRedirectUri(u)) {
          return res.status(400).json({
            error: "invalid_redirect_uri",
            error_description: `Invalid or insecure redirect_uri: ${String(u).slice(0, 120)}. Must use https:// (or http://localhost for local CLI).`,
          });
        }
        redirectUris.push(String(u));
      }

      const requestedAuthMethod = String(body.token_endpoint_auth_method || "none").trim();
      const tokenEndpointAuthMethod = ["none", "client_secret_post", "client_secret_basic"].includes(
        requestedAuthMethod
      )
        ? requestedAuthMethod
        : "none";

      const platform = detectPlatformInfo(redirectUris[0], body.client_name || "MCP OAuth Client");
      const clientId = `wg_cid_${crypto.randomBytes(16).toString("base64url")}`;
      let clientSecret = null;
      let clientSecretHash = null;

      if (tokenEndpointAuthMethod !== "none") {
        clientSecret = `wg_csec_${crypto.randomBytes(24).toString("base64url")}`;
        clientSecretHash = sha256Hex(clientSecret);
      }

      const grantTypes = ["authorization_code", "refresh_token"];
      const responseTypes = ["code"];
      const issuedAt = Math.floor(Date.now() / 1000);

      await registerOAuthClient({
        clientId,
        clientSecretHash,
        clientName: platform.displayName,
        redirectUris,
        grantTypes,
        responseTypes,
        tokenEndpointAuthMethod,
        clientUri: body.client_uri || platform.origin || null,
      });

      const responsePayload = {
        client_id: clientId,
        client_id_issued_at: issuedAt,
        client_name: platform.displayName,
        redirect_uris: redirectUris,
        grant_types: grantTypes,
        response_types: responseTypes,
        token_endpoint_auth_method: tokenEndpointAuthMethod,
      };
      if (clientSecret) {
        responsePayload.client_secret = clientSecret;
        responsePayload.client_secret_expires_at = 0;
      }

      return res.status(201).json(responsePayload);
    }

    // =========================================================================
    // 3. Pre-Consent Validation for Web3 OAuth Screen (`/oauth/authorize`)
    // =========================================================================
    if (endpoint === "client-info") {
      if (req.method !== "GET") {
        return res.status(405).json({ error: "method_not_allowed" });
      }
      const clientId = String(req.query?.client_id || "").trim();
      const redirectUri = String(req.query?.redirect_uri || "").trim();
      const responseType = String(req.query?.response_type || "code").trim();
      const codeChallenge = String(req.query?.code_challenge || "").trim();
      const codeChallengeMethod = String(req.query?.code_challenge_method || "S256").trim();
      const rawResource = req.query?.resource ? String(req.query.resource).trim() : "";
      const rawScope = String(req.query?.scope || "").trim();

      const resolved = await resolveVerifiedClient(clientId, redirectUri);
      if (!resolved.ok) {
        return res.status(400).json({
          ok: false,
          error: resolved.error,
          errorDescription: resolved.errorDescription,
        });
      }

      if (responseType !== "code") {
        return res.status(400).json({
          ok: false,
          error: "unsupported_response_type",
          errorDescription: "Only response_type=code is supported by OAuth 2.1.",
        });
      }

      if (!codeChallenge || codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{42,64}$/.test(codeChallenge)) {
        return res.status(400).json({
          ok: false,
          error: "invalid_request",
          errorDescription: "OAuth 2.1 requires PKCE with code_challenge_method=S256.",
        });
      }

      const resCheck = validateResourceIndicator(rawResource, baseUrl);
      if (!resCheck.ok) {
        return res.status(400).json({
          ok: false,
          error: resCheck.error,
          errorDescription: resCheck.errorDescription,
        });
      }

      const platform = detectPlatformInfo(redirectUri, resolved.client.clientName);
      const { vaultScopes, oauthScopeString } = resolveGrantedScopes(rawScope, "full");

      return res.status(200).json({
        ok: true,
        issuer: baseUrl,
        resource: resCheck.resource,
        requestedScopes: vaultScopes,
        oauthScopeString,
        client: {
          clientId: resolved.client.clientId,
          clientName: platform.displayName,
          platform: platform.platform,
          platformBadge: platform.badge,
          redirectOrigin: platform.origin,
          redirectUri,
          registrationSource: resolved.client.source,
        },
      });
    }

    // =========================================================================
    // 4. Authenticated Web3 Consent Approval / Denial (`POST /api/oauth/approve`)
    // =========================================================================
    if (endpoint === "approve") {
      if (req.method !== "POST") {
        return res.status(405).json({ error: "method_not_allowed" });
      }
      const body = await parseOAuthBody(req);
      const decision = String(body.decision || "approve").trim();
      const clientId = String(body.client_id || "").trim();
      const redirectUri = String(body.redirect_uri || "").trim();
      const stateParam = body.state !== undefined ? String(body.state) : "";

      // Always verify clientId + redirectUri BEFORE constructing any redirect URL (prevents open redirect)
      const resolved = await resolveVerifiedClient(clientId, redirectUri);
      if (!resolved.ok) {
        return res.status(400).json({
          ok: false,
          error: resolved.error,
          errorDescription: resolved.errorDescription,
        });
      }

      if (decision === "deny") {
        const denyUrl = buildAuthRedirectUrl(
          redirectUri,
          {
            error: "access_denied",
            error_description: "The vault owner declined the MCP authorization request.",
            state: stateParam,
          },
          baseUrl
        );
        return res.status(200).json({ ok: true, redirectUrl: denyUrl });
      }

      const session = getAuthenticatedSession(req);
      if (!session) {
        return res.status(401).json({
          ok: false,
          error: "Sign in with your Web3 wallet (EIP-4361 SIWE) before approving OAuth access.",
        });
      }

      const codeChallenge = String(body.code_challenge || "").trim();
      const codeChallengeMethod = String(body.code_challenge_method || "S256").trim();
      if (!codeChallenge || codeChallengeMethod !== "S256" || !/^[A-Za-z0-9_-]{42,64}$/.test(codeChallenge)) {
        return res.status(400).json({
          ok: false,
          error: "PKCE S256 code_challenge is required.",
        });
      }

      const resCheck = validateResourceIndicator(body.resource || "", baseUrl);
      if (!resCheck.ok) {
        return res.status(400).json({ ok: false, error: resCheck.errorDescription });
      }

      const vaultAddress = String(body.vaultAddress || "").trim();
      const sessionKeyAddress = String(body.sessionKeyAddress || "").trim();
      const sessionPrivateKey = String(body.sessionPrivateKey || "").trim();
      const scopeMode = body.scopeMode === "readonly" ? "readonly" : "full";

      if (!ethers.isAddress(vaultAddress) || !ethers.isAddress(sessionKeyAddress)) {
        return res.status(400).json({
          ok: false,
          error: "Valid vaultAddress and sessionKeyAddress are required.",
        });
      }
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(sessionPrivateKey)) {
        return res.status(400).json({
          ok: false,
          error: "sessionPrivateKey is required for split-secret OAuth MCP wrapping.",
        });
      }

      const derivedWallet = new ethers.Wallet(
        sessionPrivateKey.startsWith("0x") ? sessionPrivateKey : `0x${sessionPrivateKey}`
      );
      if (derivedWallet.address.toLowerCase() !== sessionKeyAddress.toLowerCase()) {
        return res.status(400).json({
          ok: false,
          error: "sessionPrivateKey does not match sessionKeyAddress.",
        });
      }

      const cfg = getEnvConfig();
      const provider = getProvider();
      if (ethers.isAddress(cfg.vaultFactoryAddress)) {
        const factory = getFactoryContract(provider);
        const genuine = await factory.isWardGateVault(vaultAddress);
        if (!genuine) {
          return res.status(400).json({
            ok: false,
            error: "Vault was not deployed by the official WardGateVaultFactory.",
          });
        }
      }

      const vault = getVaultV2Contract(vaultAddress, provider);
      let [onChainOwner, sessionStatus] = await Promise.all([
        vault.owner(),
        vault.getSessionStatus(sessionKeyAddress),
      ]);
      for (let attempt = 0; attempt < 4 && !sessionStatus.activeNow; attempt += 1) {
        await new Promise((r) => setTimeout(r, 1500));
        [onChainOwner, sessionStatus] = await Promise.all([
          vault.owner(),
          vault.getSessionStatus(sessionKeyAddress),
        ]);
      }

      if (onChainOwner.toLowerCase() !== session.address.toLowerCase()) {
        return res.status(403).json({
          ok: false,
          error: "Authenticated wallet does not own this WardGate smart vault.",
        });
      }
      if (!sessionStatus.activeNow) {
        return res.status(400).json({
          ok: false,
          error: `Session key ${sessionKeyAddress} is not active on vault ${vaultAddress}.`,
        });
      }

      const platform = detectPlatformInfo(redirectUri, resolved.client.clientName);
      const agentName = String(body.agentName || platform.displayName).trim().slice(0, 80);
      const { vaultScopes, oauthScopeString } = resolveGrantedScopes(body.scope || "", scopeMode);

      // Split-secret envelope: rootSecretB64 is NEVER stored in agent_connections
      const rootSecretB64 = generateOAuthRootSecret();
      const envelope = wrapSessionPrivateKey(sessionPrivateKey, rootSecretB64, vaultAddress);
      const grantPlaceholderHash = sha256Hex(`oauth_grant:${crypto.randomUUID()}`);

      const createdAgent = await createAgentConnection({
        ownerAddress: session.address,
        vaultAddress: ethers.getAddress(vaultAddress),
        sessionKeyAddress: ethers.getAddress(sessionKeyAddress),
        agentName,
        custodyMode: "envelope",
        authMethod: "oauth",
        oauthClientName: platform.displayName,
        tokenHash: grantPlaceholderHash,
        tokenPrefix: `OAuth 2.1 · ${platform.badge}`,
        envelope,
        scopes: vaultScopes,
        expiresAt: Number(sessionStatus.expiresAt),
      });

      await upsertUserVault({
        vaultAddress: ethers.getAddress(vaultAddress),
        ownerAddress: session.address,
      });

      const rawAuthCode = `wg_oac_${crypto.randomBytes(24).toString("base64url")}`;
      const codeHash = sha256Hex(rawAuthCode);
      const secretEnvelope = wrapSecretForAuthCode(rootSecretB64, rawAuthCode);

      await createOAuthAuthCode({
        codeHash,
        clientId: resolved.client.clientId,
        agentId: createdAgent.id,
        redirectUri,
        codeChallenge,
        codeChallengeMethod: "S256",
        scope: oauthScopeString,
        resource: resCheck.resource,
        secretEnvelope,
        ttlSeconds: AUTH_CODE_TTL_SECONDS,
      });

      const redirectUrl = buildAuthRedirectUrl(
        redirectUri,
        {
          code: rawAuthCode,
          state: stateParam,
        },
        baseUrl
      );

      return res.status(200).json({
        ok: true,
        agentId: createdAgent.id,
        redirectUrl,
      });
    }

    // =========================================================================
    // 5. OAuth 2.1 Token Endpoint (`authorization_code` + `refresh_token`)
    // =========================================================================
    if (endpoint === "token") {
      if (req.method !== "POST") {
        return res.status(405).json({ error: "invalid_request", error_description: "POST required." });
      }
      let body;
      try {
        body = await parseOAuthBody(req);
      } catch {
        return res.status(400).json({
          error: "invalid_request",
          error_description: "Malformed request body.",
        });
      }

      const grantType = String(body.grant_type || "").trim();
      const { clientId, clientSecret } = extractClientCredentials(req, body);

      if (!clientId) {
        return res.status(401).json({
          error: "invalid_client",
          error_description: "Missing client_id.",
        });
      }

      const resolved = await resolveVerifiedClient(clientId, null);
      if (!resolved.ok) {
        return res.status(401).json({
          error: "invalid_client",
          error_description: resolved.errorDescription,
        });
      }

      const client = resolved.client;
      if (client.tokenEndpointAuthMethod !== "none" && client.clientSecretHash) {
        if (!clientSecret || !timingSafeHexEqual(sha256Hex(clientSecret), client.clientSecretHash)) {
          return res.status(401).json({
            error: "invalid_client",
            error_description: "Invalid client_secret.",
          });
        }
      }

      if (grantType === "authorization_code") {
        const rawCode = String(body.code || "").trim();
        const redirectUri = String(body.redirect_uri || "").trim();
        const codeVerifier = String(body.code_verifier || "").trim();

        if (!rawCode || !codeVerifier) {
          return res.status(400).json({
            error: "invalid_request",
            error_description: "code and PKCE code_verifier are required.",
          });
        }

        const consumed = await consumeOAuthAuthCode(sha256Hex(rawCode));
        if (consumed.status !== "ok" || !consumed.record) {
          return res.status(400).json({
            error: "invalid_grant",
            error_description:
              consumed.status === "replayed"
                ? "Authorization code was already used; associated grant has been revoked."
                : "Authorization code is invalid or expired.",
          });
        }

        const rec = consumed.record;
        if (rec.clientId !== client.clientId) {
          return res.status(400).json({
            error: "invalid_grant",
            error_description: "Authorization code was not issued to this client_id.",
          });
        }
        if (redirectUri && redirectUri !== rec.redirectUri) {
          return res.status(400).json({
            error: "invalid_grant",
            error_description: "redirect_uri mismatch.",
          });
        }
        if (!verifyPkceS256(codeVerifier, rec.codeChallenge)) {
          return res.status(400).json({
            error: "invalid_grant",
            error_description: "PKCE S256 code_verifier verification failed.",
          });
        }

        if (body.resource) {
          const resCheck = validateResourceIndicator(body.resource, baseUrl);
          if (!resCheck.ok) {
            return res.status(400).json({
              error: resCheck.error,
              error_description: resCheck.errorDescription,
            });
          }
        }

        let rootSecretB64;
        try {
          rootSecretB64 = unwrapSecretFromAuthCode(rec.secretEnvelope, rawCode);
        } catch {
          return res.status(400).json({
            error: "invalid_grant",
            error_description: "Failed to unwrap authorization grant.",
          });
        }

        const pair = mintOAuthTokenPair(rootSecretB64);
        const nowSec = Math.floor(Date.now() / 1000);
        const accessExpiresAt = nowSec + ACCESS_TOKEN_TTL_SECONDS;
        const refreshExpiresAt = nowSec + 365 * 24 * 3600; // Bounded by on-chain session expiresAt during lookup

        await issueOAuthTokenGrant({
          agentId: rec.agentId,
          clientId: client.clientId,
          accessTokenHash: pair.accessTokenHash,
          refreshTokenHash: pair.refreshTokenHash,
          scope: rec.scope,
          resource: rec.resource,
          accessExpiresAt,
          refreshExpiresAt,
        });

        return res.status(200).json({
          access_token: pair.accessToken,
          token_type: "Bearer",
          expires_in: ACCESS_TOKEN_TTL_SECONDS,
          refresh_token: pair.refreshToken,
          scope: rec.scope,
        });
      }

      if (grantType === "refresh_token") {
        const rawRefresh = String(body.refresh_token || "").trim();
        const rootSecretB64 = extractOAuthRootSecret(rawRefresh);
        if (!rawRefresh.startsWith("wg_ort_") || !rootSecretB64) {
          return res.status(400).json({
            error: "invalid_grant",
            error_description: "Malformed refresh_token.",
          });
        }

        if (body.resource) {
          const resCheck = validateResourceIndicator(body.resource, baseUrl);
          if (!resCheck.ok) {
            return res.status(400).json({
              error: resCheck.error,
              error_description: resCheck.errorDescription,
            });
          }
        }

        const nextPair = mintOAuthTokenPair(rootSecretB64);
        const rotated = await rotateOAuthRefreshToken({
          refreshTokenHash: sha256Hex(rawRefresh),
          clientId: client.clientId,
          newAccessTokenHash: nextPair.accessTokenHash,
          newRefreshTokenHash: nextPair.refreshTokenHash,
          accessTtlSeconds: ACCESS_TOKEN_TTL_SECONDS,
        });

        if (rotated.status !== "ok") {
          return res.status(400).json({
            error: "invalid_grant",
            error_description:
              rotated.status === "replayed"
                ? "Refresh token replay detected; grant family revoked."
                : "Refresh token is invalid, expired, or revoked.",
          });
        }

        return res.status(200).json({
          access_token: nextPair.accessToken,
          token_type: "Bearer",
          expires_in: rotated.expiresIn,
          refresh_token: nextPair.refreshToken,
          scope: rotated.scope,
        });
      }

      return res.status(400).json({
        error: "unsupported_grant_type",
        error_description: "Supported grant_types: authorization_code, refresh_token.",
      });
    }

    // =========================================================================
    // 6. RFC 7009 Token Revocation (`POST /api/oauth/revoke`)
    // =========================================================================
    if (endpoint === "revoke") {
      if (req.method !== "POST") {
        return res.status(405).json({ error: "method_not_allowed" });
      }
      const body = await parseOAuthBody(req).catch(() => ({}));
      const rawToken = String(body.token || "").trim();
      if (rawToken) {
        const tokenHash = sha256Hex(rawToken);
        await revokeOAuthTokenByHash(tokenHash);
        const sess = getAuthenticatedSession(req);
        if (sess && body.agentId) {
          await revokeAgentConnectionInDb(String(body.agentId), sess.address);
        }
      }
      // RFC 7009 mandates 200 OK even if token was already invalid/revoked
      return res.status(200).json({ ok: true });
    }

    return res.status(404).json({ error: `Unknown OAuth endpoint: ${endpoint}` });
  } catch (err) {
    if (!res.writableEnded) {
      return res.status(500).json({
        error: "server_error",
        error_description: err.message || "Internal OAuth server error.",
      });
    }
  }
}
