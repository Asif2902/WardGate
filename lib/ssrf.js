import dns from "node:dns/promises";
import net from "node:net";

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT (RFC 6598)
  if (a === 169 && b === 254) return true; // Cloud metadata / link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking (RFC 2544)
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast / reserved / broadcast
  return false;
}

function hextetsToIpv4(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function parseIpv6ToHextets(ip) {
  const raw = String(ip || "").trim().toLowerCase();
  if (!raw || raw.includes("%")) return null;

  const halves = raw.split("::");
  if (halves.length > 2) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(":");
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1 || !net.isIPv4(tok)) return null;
        const octets = tok.split(".").map(Number);
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(halves[0]);
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!left || !right) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

function isPrivateOrReservedIpv6(ip) {
  const h = parseIpv6ToHextets(ip);
  if (!h) return true; // Fail closed on malformed or zoned IPv6

  // Unspecified (::) and Loopback (::1)
  const firstSevenZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0;
  if (firstSevenZero && (h[7] === 0 || h[7] === 1)) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96) — handles both dotted (::ffff:127.0.0.1) and hex-normalized (::ffff:7f00:1)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isPrivateOrReservedIpv4(hextetsToIpv4(h[6], h[7]));
  }

  // IPv4-translated (::ffff:0:0:0/96, RFC 2765)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return isPrivateOrReservedIpv4(hextetsToIpv4(h[6], h[7]));
  }

  // Deprecated IPv4-compatible (::/96)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isPrivateOrReservedIpv4(hextetsToIpv4(h[6], h[7]));
  }

  // NAT64 well-known prefix (64:ff9b::/96) & local-use (64:ff9b:1::/48)
  if (h[0] === 0x0064 && h[1] === 0xff9b) {
    if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return isPrivateOrReservedIpv4(hextetsToIpv4(h[6], h[7]));
    }
    if (h[2] === 0x0001) return true;
  }

  // 6to4 (2002::/16) embedding an IPv4 address in hextets 1..2
  if (h[0] === 0x2002) {
    return isPrivateOrReservedIpv4(hextetsToIpv4(h[1], h[2]));
  }

  // Discard-only (100::/64)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true;

  // Teredo (2001:0::/32) & Documentation (2001:db8::/32)
  if (h[0] === 0x2001 && (h[1] === 0x0000 || h[1] === 0x0db8)) return true;

  // Unique local (fc00::/7), Link-local (fe80::/10), Site-local (fec0::/10), Multicast (ff00::/8)
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  if ((h[0] & 0xffc0) === 0xfec0) return true;
  if ((h[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isBlockedIp(ip) {
  const cleaned = String(ip || "").trim().replace(/^\[|\]$/g, "");
  const version = net.isIP(cleaned);
  if (version === 4) return isPrivateOrReservedIpv4(cleaned);
  if (version === 6) return isPrivateOrReservedIpv6(cleaned);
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

  if (parsed.username || parsed.password) {
    throw new Error("Embedded credentials in x402 URLs are not allowed.");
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

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal|.*\.home\.arpa|metadata)$/i.test(hostname)) {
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
