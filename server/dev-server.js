import "dotenv/config";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import configHandler from "../api/config.js";
import authHandler from "../api/auth.js";
import agentsHandler from "../api/agents.js";
import paymentsHandler from "../api/payments.js";
import mcpHandler from "../api/mcp.js";
import trustedX402Handler from "../api/x402/trusted.js";
import untrustedX402Handler from "../api/x402/untrusted.js";
import agentExecuteHandler from "../api/agent/execute.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(ROOT_DIR, "public");
const PORT = Number(process.env.PORT || 3000);

const API_ROUTES = {
  "/api/config": configHandler,
  "/api/auth": authHandler,
  "/api/agents": agentsHandler,
  "/api/payments": paymentsHandler,
  "/api/mcp": mcpHandler,
  "/api/x402/trusted": trustedX402Handler,
  "/api/x402/untrusted": untrustedX402Handler,
  "/api/agent/execute": agentExecuteHandler,
};

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

function enhanceResponse(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (data) => {
    if (!res.getHeader("Content-Type")) {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
    }
    res.end(JSON.stringify(data));
    return res;
  };
  return res;
}

async function readRequestBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  if (chunks.length === 0) return "";
  return Buffer.concat(chunks).toString("utf8");
}

export function createWardGateServer() {
  return http.createServer(async (req, res) => {
    enhanceResponse(res);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");

    const parsedUrl = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
    const pathname = parsedUrl.pathname;

    // OAuth 2.1 / MCP Protected Resource Metadata discovery (RFC 9728 root + path-suffixed)
    if (
      pathname === "/.well-known/oauth-protected-resource" ||
      pathname.startsWith("/.well-known/oauth-protected-resource/")
    ) {
      const proto = req.headers["x-forwarded-proto"] || "http";
      const base = `${proto}://${req.headers.host || `127.0.0.1:${PORT}`}`;
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.status(200).json({
        resource: `${base}/api/mcp`,
        bearer_methods_supported: ["header"],
        scopes_supported: ["vault:read", "payment:request", "x402:fetch"],
        resource_documentation: `${base}/`,
      });
      return;
    }

    // 1. Serverless API routes (8 total, matching Vercel Hobby limits)
    const apiHandler = API_ROUTES[pathname];
    if (apiHandler) {
      res.setHeader("Cache-Control", "no-store, max-age=0");
      req.query = Object.fromEntries(parsedUrl.searchParams.entries());
      if (req.method === "POST" || req.method === "PUT" || req.method === "PATCH") {
        const rawBody = await readRequestBody(req);
        try {
          req.body = rawBody ? JSON.parse(rawBody) : {};
        } catch {
          req.body = rawBody;
        }
      }
      try {
        await apiHandler(req, res);
      } catch (err) {
        if (!res.writableEnded) {
          res.status(500).json({ error: err.message || "Internal server error" });
        }
      }
      return;
    }

    // 2. Static files from public/
    const relativePath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const safePath = path.normalize(path.join(PUBLIC_DIR, relativePath));
    if (!safePath.startsWith(PUBLIC_DIR)) {
      res.status(403).end("Forbidden");
      return;
    }

    if (fs.existsSync(safePath) && fs.statSync(safePath).isFile()) {
      const ext = path.extname(safePath).toLowerCase();
      res.setHeader("Content-Type", MIME_TYPES[ext] || "application/octet-stream");
      if (ext === ".html" || ext === ".css" || ext === ".js" || ext === ".mjs") {
        res.setHeader("Cache-Control", "no-store, max-age=0");
      }
      fs.createReadStream(safePath).pipe(res);
      return;
    }

    res.status(404).json({ error: `Not found: ${pathname}` });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createWardGateServer();
  server.listen(PORT, "127.0.0.1", () => {
    console.log(`WardGate v2 multi-user runtime listening on http://127.0.0.1:${PORT}`);
    console.log(`  Web App       : http://127.0.0.1:${PORT}/`);
    console.log(`  MCP Endpoint  : http://127.0.0.1:${PORT}/api/mcp`);
    console.log(`  Auth (SIWE)   : http://127.0.0.1:${PORT}/api/auth`);
    console.log(`  Agents API    : http://127.0.0.1:${PORT}/api/agents`);
    console.log(`  Payments API  : http://127.0.0.1:${PORT}/api/payments`);
    console.log(`  Trusted x402  : http://127.0.0.1:${PORT}/api/x402/trusted`);
    console.log(`  Untrusted x402: http://127.0.0.1:${PORT}/api/x402/untrusted`);
  });
}
