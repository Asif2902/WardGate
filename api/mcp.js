import { ethers } from "ethers";
import {
  sha256Hex,
  unwrapSessionPrivateKey,
} from "../lib/crypto-envelope.js";
import {
  findActiveAgentByTokenHash,
  touchAgentLastUsed,
} from "../lib/db.js";
import {
  executeMcpTool,
  MCP_TOOL_DEFINITIONS,
} from "../lib/mcp-tools.js";

const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";

function negotiateProtocolVersion(requested) {
  if (typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested.trim())) {
    return requested.trim();
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function resolveBaseUrl(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${process.env.PORT || 3000}`;
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = req.headers["x-forwarded-proto"] || (isLocal ? "http" : "https");
  return `${proto}://${host}`;
}

function applyMcpCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Accept, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID"
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, MCP-Protocol-Version, WWW-Authenticate");
}

function extractBearerToken(req) {
  const auth = req.headers?.authorization || req.headers?.Authorization || "";
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  return token.startsWith("wg_mcp_") ? token : null;
}

async function parseRequestJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (Buffer.isBuffer(req.body)) {
      const text = req.body.toString("utf8").trim();
      return text ? JSON.parse(text) : {};
    }
    if (typeof req.body === "string") {
      const text = req.body.trim();
      return text ? JSON.parse(text) : {};
    }
    return req.body;
  }

  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function prefersSseOnly(req) {
  const accept = String(req.headers?.accept || "").toLowerCase();
  return accept.includes("text/event-stream") && !accept.includes("application/json") && !accept.includes("*/*");
}

function sendJsonRpcResponse(req, res, payload, { protocolVersion, sessionId }) {
  if (protocolVersion) res.setHeader("MCP-Protocol-Version", protocolVersion);
  if (sessionId) res.setHeader("Mcp-Session-Id", sessionId);

  if (prefersSseOnly(req)) {
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.status(200);
    const items = Array.isArray(payload) ? payload : [payload];
    for (const item of items) {
      res.write(`event: message\ndata: ${JSON.stringify(item)}\n\n`);
    }
    res.end();
    return;
  }

  res.status(200).json(payload);
}

async function handleJsonRpcMessage(msg, { agent, sessionWallet, baseUrl }) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
    };
  }

  // JSON-RPC notifications (no id, or notifications/* with null id) require no response object
  if (msg.id === undefined || (msg.id === null && String(msg.method || "").startsWith("notifications/"))) {
    return null;
  }

  try {
    if (msg.method === "initialize") {
      const negotiatedVersion = negotiateProtocolVersion(msg.params?.protocolVersion);
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: negotiatedVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { listChanged: false },
            prompts: { listChanged: false },
          },
          serverInfo: {
            name: "wardgate-mcp-firewall",
            version: "2.0.0",
          },
          instructions: `Connected to WardGate non-custodial smart vault ${agent.vaultAddress} as '${agent.agentName}'. Use wardgate_get_vault_status to check spending limits and mode before requesting payments or calling x402 APIs.`,
        },
      };
    }

    if (msg.method === "ping") {
      return { jsonrpc: "2.0", id: msg.id, result: {} };
    }

    if (msg.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: MCP_TOOL_DEFINITIONS,
        },
      };
    }

    if (msg.method === "resources/list") {
      return { jsonrpc: "2.0", id: msg.id, result: { resources: [] } };
    }

    if (msg.method === "resources/templates/list") {
      return { jsonrpc: "2.0", id: msg.id, result: { resourceTemplates: [] } };
    }

    if (msg.method === "prompts/list") {
      return { jsonrpc: "2.0", id: msg.id, result: { prompts: [] } };
    }

    if (msg.method === "logging/setLevel") {
      return { jsonrpc: "2.0", id: msg.id, result: {} };
    }

    if (msg.method === "tools/call") {
      const toolName = msg.params?.name;
      const toolArgs = msg.params?.arguments || {};
      if (!toolName) {
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32602, message: "Missing tool name in params.name." },
        };
      }

      const output = await executeMcpTool({
        toolName,
        args: toolArgs,
        agent,
        sessionWallet,
        baseUrl,
      });
      await touchAgentLastUsed(agent.id);

      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify(output, null, 2),
            },
          ],
          isError: Boolean(output?.isError),
        },
      };
    }

    return {
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32601, message: `Method not found: ${msg.method}` },
    };
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                isError: true,
                error: err.message || String(err),
              },
              null,
              2
            ),
          },
        ],
        isError: true,
      },
    };
  }
}

export default async function handler(req, res) {
  applyMcpCors(res);
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  try {
    const baseUrl = resolveBaseUrl(req);
    const isWellKnown =
      req.query?.wellKnown === "oauth-protected-resource" ||
      String(req.url || "").includes("oauth-protected-resource");

    if (isWellKnown) {
      return res.status(200).json({
        resource: `${baseUrl}/api/mcp`,
        bearer_methods_supported: ["header"],
        scopes_supported: ["vault:read", "payment:request", "x402:fetch"],
        resource_documentation: `${baseUrl}/`,
      });
    }

    // Public discovery response on unauthenticated GET when Accept does not demand SSE stream
    if (req.method === "GET" && !extractBearerToken(req)) {
      const accept = String(req.headers?.accept || "");
      if (accept.includes("text/event-stream")) {
        res.setHeader(
          "WWW-Authenticate",
          `Bearer realm="WardGate MCP", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`
        );
        return res.status(401).json({ error: "Missing or invalid WardGate MCP Bearer token." });
      }
      return res.status(200).json({
        protocol: "Model Context Protocol (Streamable HTTP)",
        protocolVersion: DEFAULT_PROTOCOL_VERSION,
        supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
        server: "wardgate-mcp-firewall",
        version: "2.0.0",
        endpoint: `${baseUrl}/api/mcp`,
        authentication: "Authorization: Bearer wg_mcp_<token>",
        tools: MCP_TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description })),
      });
    }

    if (req.method === "DELETE") {
      return res.status(200).json({ ok: true });
    }

    const rawToken = extractBearerToken(req);
    if (!rawToken) {
      res.setHeader("WWW-Authenticate", `Bearer realm="WardGate MCP"`);
      return res.status(401).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Unauthorized: Provide Authorization: Bearer wg_mcp_<token>." },
      });
    }

    const tokenHash = sha256Hex(rawToken);
    const agent = await findActiveAgentByTokenHash(tokenHash);
    if (!agent) {
      res.setHeader("WWW-Authenticate", `Bearer realm="WardGate MCP", error="invalid_token"`);
      return res.status(401).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "Unauthorized: MCP token is invalid, expired, or revoked." },
      });
    }

    if (req.method === "GET") {
      // Stateless Streamable HTTP server returns 405 with Allow header for standalone GET SSE per MCP spec
      res.setHeader("Allow", "POST, OPTIONS, DELETE");
      return res.status(405).json({
        error: "Stateless Streamable HTTP endpoint: send JSON-RPC requests via POST /api/mcp.",
      });
    }

    if (req.method !== "POST") {
      res.setHeader("Allow", "POST, OPTIONS, DELETE");
      return res.status(405).json({ error: "Method not allowed." });
    }

    let sessionWallet = null;
    if (agent.custodyMode === "envelope" && agent.envelope) {
      try {
        const unwrappedKey = unwrapSessionPrivateKey(agent.envelope, rawToken, agent.vaultAddress);
        sessionWallet = new ethers.Wallet(unwrappedKey);
      } catch {
        return res.status(401).json({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32001, message: "Failed to unwrap session key envelope with provided token." },
        });
      }
    }

    let payload;
    try {
      payload = await parseRequestJsonBody(req);
    } catch {
      return res.status(400).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: request body must be valid JSON." },
      });
    }

    const headerProto = negotiateProtocolVersion(req.headers?.["mcp-protocol-version"]);
    const sessionId = `wg_${agent.id}`;

    if (Array.isArray(payload)) {
      const responses = [];
      let negotiated = headerProto;
      for (const item of payload) {
        const r = await handleJsonRpcMessage(item, { agent, sessionWallet, baseUrl });
        if (r) {
          if (r.result?.protocolVersion) negotiated = r.result.protocolVersion;
          responses.push(r);
        }
      }
      if (responses.length === 0) {
        res.setHeader("MCP-Protocol-Version", negotiated);
        res.setHeader("Mcp-Session-Id", sessionId);
        return res.status(202).end();
      }
      return sendJsonRpcResponse(req, res, responses, { protocolVersion: negotiated, sessionId });
    }

    const responseObj = await handleJsonRpcMessage(payload, { agent, sessionWallet, baseUrl });
    const negotiated = responseObj?.result?.protocolVersion || headerProto;
    if (!responseObj) {
      res.setHeader("MCP-Protocol-Version", negotiated);
      res.setHeader("Mcp-Session-Id", sessionId);
      return res.status(202).end();
    }
    return sendJsonRpcResponse(req, res, responseObj, { protocolVersion: negotiated, sessionId });
  } catch (err) {
    if (!res.writableEnded) {
      return res.status(500).json({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32603, message: err.message || "Internal MCP server error." },
      });
    }
  }
}
