import crypto from "node:crypto";
import { ethers } from "ethers";

const COOKIE_NAME = "wg_session";
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days

function getCookieSecret() {
  const configured = (process.env.SESSION_COOKIE_SECRET || process.env.SERVER_PEPPER || "").trim();
  if (configured.length >= 16) return configured;
  if (process.env.VERCEL === "1" || process.env.NODE_ENV === "production") {
    throw new Error("SESSION_COOKIE_SECRET (>= 16 chars) must be set in production.");
  }
  return "wardgate-local-dev-cookie-secret-44005";
}

export function buildSiweMessage({ domain, address, uri, chainId, nonce, issuedAt }) {
  const checksumAddr = ethers.getAddress(address);
  return [
    `${domain} wants you to sign in with your Ethereum account:`,
    checksumAddr,
    "",
    "Sign in to WardGate to manage your non-custodial vault metadata and AI agent MCP connections. This signature costs zero gas and never grants token spending authority.",
    "",
    `URI: ${uri}`,
    "Version: 1",
    `Chain ID: ${chainId}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
  ].join("\n");
}

export function parseSiweMessage(message) {
  if (!message || typeof message !== "string") return null;
  const lines = message.split(/\r?\n/);
  const headerMatch = lines[0]?.match(/^(.+) wants you to sign in with your Ethereum account:$/);
  const address = lines[1]?.trim();
  if (!headerMatch || !ethers.isAddress(address)) return null;

  const fields = {};
  for (const line of lines.slice(2)) {
    const m = line.match(/^([A-Za-z0-9 ]+):\s*(.+)$/);
    if (m) fields[m[1].trim()] = m[2].trim();
  }

  return {
    domain: headerMatch[1].trim(),
    address: ethers.getAddress(address),
    uri: fields["URI"] || "",
    version: fields["Version"] || "",
    chainId: Number(fields["Chain ID"] || 0),
    nonce: fields["Nonce"] || "",
    issuedAt: fields["Issued At"] || "",
  };
}

export async function verifySiweSignature(message, signature, provider = null) {
  const parsed = parseSiweMessage(message);
  if (!parsed || !parsed.nonce) {
    throw new Error("Malformed EIP-4361 Sign-In With Ethereum message.");
  }

  let valid = false;
  try {
    const recovered = ethers.verifyMessage(message, signature);
    valid = recovered.toLowerCase() === parsed.address.toLowerCase();
  } catch {
    valid = false;
  }

  // Fallback for ERC-1271 smart contract wallets if EOA ecrecover did not match
  if (!valid && provider) {
    try {
      const erc1271 = new ethers.Contract(
        parsed.address,
        ["function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)"],
        provider
      );
      const magic = await erc1271.isValidSignature(ethers.hashMessage(message), signature);
      valid = magic === "0x1626ba7e";
    } catch {
      valid = false;
    }
  }

  if (!valid) {
    throw new Error("Invalid wallet signature for Sign-In With Ethereum.");
  }

  return parsed;
}

export function issueSessionToken(ownerAddress) {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload = {
    sub: ethers.getAddress(ownerAddress),
    iat: nowSec,
    exp: nowSec + SESSION_TTL_SECONDS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto
    .createHmac("sha256", getCookieSecret())
    .update(payloadB64, "utf8")
    .digest("base64url");
  return `${payloadB64}.${sig}`;
}

export function verifySessionToken(token) {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [payloadB64, providedSig] = token.split(".");
  if (!payloadB64 || !providedSig) return null;

  const expectedSig = crypto
    .createHmac("sha256", getCookieSecret())
    .update(payloadB64, "utf8")
    .digest("base64url");

  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload?.sub || !ethers.isAddress(payload.sub) || Number(payload.exp) <= nowSec) {
      return null;
    }
    return {
      address: ethers.getAddress(payload.sub),
      issuedAt: payload.iat,
      expiresAt: payload.exp,
    };
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return out;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

export function getAuthenticatedSession(req) {
  const headers = req.headers || {};
  const cookies = parseCookies(headers.cookie);
  if (cookies[COOKIE_NAME]) {
    const sess = verifySessionToken(cookies[COOKIE_NAME]);
    if (sess) return sess;
  }

  const headerToken = headers["x-wardgate-session"];
  if (typeof headerToken === "string") {
    return verifySessionToken(headerToken.trim());
  }
  return null;
}

export function setSessionCookie(req, res, sessionToken) {
  const proto = req.headers?.["x-forwarded-proto"] || "";
  const host = req.headers?.host || "";
  const isHttps = proto === "https" || (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host) && Boolean(process.env.VERCEL));
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(sessionToken)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${SESSION_TTL_SECONDS}`,
  ];
  if (isHttps) attrs.push("Secure");
  res.setHeader("Set-Cookie", attrs.join("; "));
}

export function clearSessionCookie(res) {
  res.setHeader("Set-Cookie", `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
}
