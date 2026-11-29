import dns from "node:dns/promises";
import net from "node:net";

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Cloud metadata / link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function isPrivateOrReservedIpv6(ip) {
  const normalized = ip.toLowerCase();
  if (normalized === "::1" || normalized === "::") return true;
  if (normalized.startsWith("fe80:") || normalized.startsWith("fc") || normalized.startsWith("fd")) {
    return true;
  }
  if (normalized.startsWith("::ffff:")) {
    const v4 = normalized.slice(7);
    if (net.isIPv4(v4)) return isPrivateOrReservedIpv4(v4);
  }
  return false;
}

export function isBlockedIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) return isPrivateOrReservedIpv4(ip);
  if (version === 6) return isPrivateOrReservedIpv6(ip);
  return true;
}

/**
 * Validates outbound x402 target URLs called by `/api/mcp` (`wardgate_fetch_x402`) to prevent SSRF.
 * Allows external public HTTPS endpoints, plus same-origin `/api/x402/*` testbed endpoints.
 */
export async function validateSafeX402Url(rawUrl, allowedSelfOrigin = null) {
  let parsed;
  try {
    parsed = allowedSelfOrigin && rawUrl.startsWith("/")
      ? new URL(rawUrl, allowedSelfOrigin)
      : new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: ${rawUrl}`);
  }

  // Explicitly allow WardGate's own hosted /api/x402/* endpoints (including local dev server)
  if (allowedSelfOrigin) {
    const self = new URL(allowedSelfOrigin);
    if (parsed.origin === self.origin && parsed.pathname.startsWith("/api/x402/")) {
      return parsed.toString();
    }
  }

  if (parsed.protocol !== "https:") {
    throw new Error("External x402 endpoints must use https://.");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(hostname)) {
    throw new Error(`Blocked internal hostname: ${hostname}`);
  }

  if (net.isIP(hostname)) {
    if (isBlockedIp(hostname)) {
      throw new Error(`Blocked private or loopback IP address: ${hostname}`);
    }
    return parsed.toString();
  }

  const records = await dns.lookup(hostname, { all: true });
  if (!records || records.length === 0) {
    throw new Error(`Unable to resolve hostname: ${hostname}`);
  }
  for (const rec of records) {
    if (isBlockedIp(rec.address)) {
      throw new Error(`Blocked hostname resolving to private/internal IP (${hostname}).`);
    }
  }

  return parsed.toString();
}
