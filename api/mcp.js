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

function resolveBaseUrl(req) {
  const host = req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${process.env.PORT || 3000}`;
  const isLocal = /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(host);
  const proto = req.headers["x-forwarded-proto"] || (isLocal ? "http" : "https");
  return `${proto}://${host}`;
}

function applyMcpCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization, Mcp-Session-Id");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, WWW-Authenticate");
}

function extractBearerToken(req) {
  const auth = req.headers?.authorization || req.headers?.Authorization || "";
  if (typeof auth !== "string" || !auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  return token.startsWith("wg_mcp_") ? token : null;
}

async function handleJsonRpcMessage(msg, { agent, sessionWallet, baseUrl }) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") {
    return {
      jsonrpc: "2.0",
      id: msg?.id ?? null,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request." },
    };
  }

  // JSON-RPC notifications (no id) require no response object
  if (msg.id === undefined) {
    return null;
  }

  try {
    if (msg.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: {
            tools: { listChanged: false },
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

  const baseUrl = resolveBaseUrl(req);

  if (String(req.url || "").includes("oauth-protected-resource")) {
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
      res.setHeader("WWW-Authenticate", `Bearer realm="WardGate MCP", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`);
      return res.status(401).json({ error: "Missing or invalid WardGate MCP Bearer token." });
    }
    return res.status(200).json({
      protocol: "Model Context Protocol (Streamable HTTP)",
      protocolVersion: "2025-03-26",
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
    // Stateless Streamable HTTP server returns 405 for standalone SSE listen per MCP 2025-03-26 spec
    return res.status(405).json({
      error: "Stateless Streamable HTTP endpoint: send JSON-RPC requests via POST /api/mcp.",
    });
  }

  if (req.method !== "POST") {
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

  const payload = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body;
  if (Array.isArray(payload)) {
    const responses = [];
    for (const item of payload) {
      const r = await handleJsonRpcMessage(item, { agent, sessionWallet, baseUrl });
      if (r) responses.push(r);
    }
    if (responses.length === 0) {
      return res.status(202).end();
    }
    return res.status(200).json(responses);
  }

  const responseObj = await handleJsonRpcMessage(payload, { agent, sessionWallet, baseUrl });
  if (!responseObj) {
    return res.status(202).end();
  }
  return res.status(200).json(responseObj);
}
