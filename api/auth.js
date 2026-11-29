import { ethers } from "ethers";
import {
  buildSiweMessage,
  clearSessionCookie,
  getAuthenticatedSession,
  issueSessionToken,
  setSessionCookie,
  verifySiweSignature,
} from "../lib/auth.js";
import { getEnvConfig, getProvider } from "../lib/chain.js";
import { consumeSiweNonce, issueSiweNonce } from "../lib/db.js";

function resolveDomainAndUri(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${process.env.PORT || 3000}`;
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = req.headers["x-forwarded-proto"] || (isLocal ? "http" : "https");
  return { domain: host, uri: `${proto}://${host}` };
}

export default async function handler(req, res) {
  const cfg = getEnvConfig();
  const action = String(req.query?.action || req.body?.action || "me");

  if (req.method === "GET") {
    if (action === "nonce") {
      const address = req.query?.address || "";
      const { nonce, expiresAt } = await issueSiweNonce(address);
      const { domain, uri } = resolveDomainAndUri(req);
      const issuedAt = new Date().toISOString();
      const message = ethers.isAddress(address)
        ? buildSiweMessage({
            domain,
            address,
            uri,
            chainId: cfg.chainId,
            nonce,
            issuedAt,
          })
        : null;

      return res.status(200).json({
        ok: true,
        nonce,
        expiresAt,
        chainId: cfg.chainId,
        message,
      });
    }

    const session = getAuthenticatedSession(req);
    return res.status(200).json({
      ok: true,
      authenticated: Boolean(session),
      address: session?.address || null,
      expiresAt: session?.expiresAt || null,
    });
  }

  if (req.method === "POST") {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body || {};
    const postAction = String(body.action || action);

    if (postAction === "logout") {
      clearSessionCookie(res);
      return res.status(200).json({ ok: true, authenticated: false });
    }

    if (postAction === "verify") {
      const { message, signature } = body;
      if (!message || !signature) {
        return res.status(400).json({ ok: false, error: "message and signature are required." });
      }

      try {
        const parsed = await verifySiweSignature(message, signature, getProvider());
        if (Number(parsed.chainId) !== Number(cfg.chainId)) {
          return res.status(400).json({
            ok: false,
            error: `SIWE chainId mismatch: expected ${cfg.chainId}, got ${parsed.chainId}.`,
          });
        }

        const consumed = await consumeSiweNonce(parsed.nonce);
        if (!consumed) {
          return res.status(401).json({
            ok: false,
            error: "SIWE nonce is expired or was already used.",
          });
        }

        const sessionToken = issueSessionToken(parsed.address);
        setSessionCookie(req, res, sessionToken);

        return res.status(200).json({
          ok: true,
          authenticated: true,
          address: parsed.address,
          sessionToken,
        });
      } catch (err) {
        return res.status(401).json({
          ok: false,
          error: err.message || "SIWE verification failed.",
        });
      }
    }

    return res.status(400).json({ ok: false, error: `Unsupported auth action: ${postAction}` });
  }

  return res.status(405).json({ error: "Method not allowed." });
}
