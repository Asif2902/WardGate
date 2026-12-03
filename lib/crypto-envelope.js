import crypto from "node:crypto";

const HKDF_INFO_PREFIX = "wardgate-v2-session-envelope:";

function getEffectiveServerPepper() {
  const configured = (process.env.SERVER_PEPPER || "").trim();
  if (configured.length >= 16) return configured;
  if (process.env.VERCEL === "1" || process.env.NODE_ENV === "production") {
    throw new Error("SERVER_PEPPER (>= 16 chars) must be configured in production environment variables.");
  }
  // Deterministic local dev-only fallback when .env has no SERVER_PEPPER yet
  return "wardgate-local-dev-pepper-do-not-use-in-prod-44005";
}

export function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input), "utf8").digest("hex");
}

export function generateMcpToken() {
  const rawBytes = crypto.randomBytes(32);
  const rawToken = `wg_mcp_${rawBytes.toString("base64url")}`;
  const tokenHash = sha256Hex(rawToken);
  const tokenPrefix = `${rawToken.slice(0, 12)}...${rawToken.slice(-4)}`;
  return { rawToken, tokenHash, tokenPrefix };
}

/**
 * Generates the 32-byte client-held split-secret share for OAuth 2.1 grants.
 * Embedded inside `wg_oat_<id>.<secret>` and `wg_ort_<id>.<secret>` and never stored in Turso.
 */
export function generateOAuthRootSecret() {
  return crypto.randomBytes(32).toString("base64url");
}

export function mintOAuthTokenPair(rootSecretB64) {
  if (!rootSecretB64 || typeof rootSecretB64 !== "string" || rootSecretB64.length < 32) {
    throw new Error("Invalid OAuth root secret share.");
  }
  const accessId = crypto.randomBytes(18).toString("base64url");
  const refreshId = crypto.randomBytes(18).toString("base64url");
  const accessToken = `wg_oat_${accessId}.${rootSecretB64}`;
  const refreshToken = `wg_ort_${refreshId}.${rootSecretB64}`;
  return {
    accessToken,
    accessTokenHash: sha256Hex(accessToken),
    accessTokenPrefix: `wg_oat_${accessId.slice(0, 6)}...`,
    refreshToken,
    refreshTokenHash: sha256Hex(refreshToken),
  };
}

export function extractOAuthRootSecret(rawOAuthToken) {
  if (!rawOAuthToken || typeof rawOAuthToken !== "string") return null;
  if (!rawOAuthToken.startsWith("wg_oat_") && !rawOAuthToken.startsWith("wg_ort_")) {
    return null;
  }
  const dotIdx = rawOAuthToken.indexOf(".");
  if (dotIdx <= 7 || dotIdx >= rawOAuthToken.length - 32) return null;
  const secretPart = rawOAuthToken.slice(dotIdx + 1).trim();
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(secretPart)) return null;
  return secretPart;
}

/**
 * Encrypts the OAuth root secret inside the short-lived authorization code record
 * using `HKDF-SHA256(rawAuthCode || SERVER_PEPPER)` so Turso never holds plaintext secret shares.
 */
export function wrapSecretForAuthCode(rootSecretB64, rawAuthCode) {
  const pepper = getEffectiveServerPepper();
  const salt = crypto.randomBytes(16).toString("base64");
  const iv = crypto.randomBytes(12);
  const aesKey = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(`${rawAuthCode}:${pepper}`, "utf8"),
      Buffer.from(salt, "base64"),
      Buffer.from("wardgate-v2-oauth-authcode", "utf8"),
      32
    )
  );
  try {
    const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
    cipher.setAAD(Buffer.from("wardgate-oauth-code-v2", "utf8"));
    const encrypted = Buffer.concat([cipher.update(rootSecretB64, "utf8"), cipher.final()]);
    const authTag = cipher.getAuthTag();
    return {
      ciphertext: encrypted.toString("base64"),
      iv: iv.toString("base64"),
      authTag: authTag.toString("base64"),
      salt,
    };
  } finally {
    aesKey.fill(0);
  }
}

export function unwrapSecretFromAuthCode(codeEnvelope, rawAuthCode) {
  if (!codeEnvelope?.ciphertext || !codeEnvelope?.iv || !codeEnvelope?.authTag || !codeEnvelope?.salt) {
    throw new Error("Incomplete authorization code envelope.");
  }
  const pepper = getEffectiveServerPepper();
  const aesKey = Buffer.from(
    crypto.hkdfSync(
      "sha256",
      Buffer.from(`${rawAuthCode}:${pepper}`, "utf8"),
      Buffer.from(codeEnvelope.salt, "base64"),
      Buffer.from("wardgate-v2-oauth-authcode", "utf8"),
      32
    )
  );
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      aesKey,
      Buffer.from(codeEnvelope.iv, "base64")
    );
    decipher.setAAD(Buffer.from("wardgate-oauth-code-v2", "utf8"));
    decipher.setAuthTag(Buffer.from(codeEnvelope.authTag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(codeEnvelope.ciphertext, "base64")),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } finally {
    aesKey.fill(0);
  }
}

/**
 * RFC 7636 PKCE S256 constant-time verification.
 */
export function verifyPkceS256(codeVerifier, expectedChallenge) {
  if (
    typeof codeVerifier !== "string" ||
    typeof expectedChallenge !== "string" ||
    !/^[A-Za-z0-9\-._~]{43,128}$/.test(codeVerifier) ||
    !/^[A-Za-z0-9_-]{42,64}$/.test(expectedChallenge)
  ) {
    return false;
  }
  const computed = crypto.createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  const a = Buffer.from(computed, "utf8");
  const b = Buffer.from(expectedChallenge, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function deriveWrappingKey(rawMcpToken, saltBase64, vaultAddress) {
  const pepper = getEffectiveServerPepper();
  const salt = Buffer.from(saltBase64, "base64");
  const ikm = Buffer.from(`${rawMcpToken}:${pepper}`, "utf8");
  const info = Buffer.from(`${HKDF_INFO_PREFIX}${String(vaultAddress).toLowerCase()}`, "utf8");
  const derived = crypto.hkdfSync("sha256", ikm, salt, info, 32);
  return Buffer.from(derived);
}

/**
 * Split-secret AES-256-GCM envelope encryption:
 * Neither the database row (ciphertext + salt + iv + authTag) nor SERVER_PEPPER alone
 * can recover the scoped session private key without the user's raw `wg_mcp_...` bearer token.
 */
export function wrapSessionPrivateKey(sessionPrivateKey, rawMcpToken, vaultAddress) {
  const normalizedKey = String(sessionPrivateKey || "").trim();
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(normalizedKey)) {
    throw new Error("Invalid 32-byte session private key format.");
  }
  const canonicalKey = normalizedKey.startsWith("0x") ? normalizedKey : `0x${normalizedKey}`;
  const salt = crypto.randomBytes(16).toString("base64");
  const iv = crypto.randomBytes(12);
  const aesKey = deriveWrappingKey(rawMcpToken, salt, vaultAddress);

  const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
  cipher.setAAD(Buffer.from(String(vaultAddress).toLowerCase(), "utf8"));
  const encrypted = Buffer.concat([cipher.update(canonicalKey, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  aesKey.fill(0);

  return {
    ciphertext: encrypted.toString("base64"),
    iv: iv.toString("base64"),
    authTag: authTag.toString("base64"),
    salt,
  };
}

export function unwrapSessionPrivateKey(envelope, rawMcpToken, vaultAddress) {
  if (!envelope?.ciphertext || !envelope?.iv || !envelope?.authTag || !envelope?.salt) {
    throw new Error("Incomplete encrypted session key envelope.");
  }
  const aesKey = deriveWrappingKey(rawMcpToken, envelope.salt, vaultAddress);
  try {
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      aesKey,
      Buffer.from(envelope.iv, "base64")
    );
    decipher.setAAD(Buffer.from(String(vaultAddress).toLowerCase(), "utf8"));
    decipher.setAuthTag(Buffer.from(envelope.authTag, "base64"));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(envelope.ciphertext, "base64")),
      decipher.final(),
    ]);
    return decrypted.toString("utf8");
  } finally {
    aesKey.fill(0);
  }
}
