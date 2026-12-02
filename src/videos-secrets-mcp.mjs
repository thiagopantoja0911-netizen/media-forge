import { timingSafeEqual } from "node:crypto";
import { FRAME_LAB_MCP_TOOLS, FRAME_LAB_MCP_NAMES, FRAME_LAB_MCP_READ_TOOLS } from "../frame-lab/mcp-schemas.mjs";
import { CUT_MCP_TOOLS, CUT_MCP_NAMES, CUT_MCP_READ_TOOLS, executeCutMcp } from "./cut/cut-mcp.mjs";
import { planFromShortBrief } from "./creative-director.mjs";
import { buildOnePromptBlueprint } from "./one-prompt-production.mjs";

const MODERN_PROTOCOL = "2026-07-28";
const LEGACY_PROTOCOLS = ["2025-03-26", "2025-06-18", "2025-11-25"];
const SUPPORTED_PROTOCOLS = new Set([...LEGACY_PROTOCOLS, MODERN_PROTOCOL]);
const DEFAULT_PROTOCOL = "2025-06-18";
const NO_CACHE = { ttlMs: 0, cacheScope: "private" };

export const VIDEOS_SECRETS_TOOLS = [
  {
    name:"plan_video_from_brief",
    description:"Direção criativa e artística via chat: recebe empresa e ideia, entrega três conceitos, hooks, linguagem visual, storyboard plano a plano, câmera, luz, tipografia, áudio, assets e rubrica de revisão. Não cria MP4 nem inventa marca, provas ou métricas.",
    inputSchema:{
      type:"object",additionalProperties:false,
      properties:{
        brand:{type:"string",minLength:2,maxLength:90},
        idea:{type:"string",minLength:8,maxLength:400},
        goal:{type:"string",enum:["sales","likes","shares","awareness"]},
        editing_style:{type:"string",enum:["minimal-outline-explainer-v1"],description:"Preset reutilizável de direção de arte e animação: Motion Minimalista P&B, inspirado na referência enviada em 17/11/2026."},
        platform:{type:"string",maxLength:50},
        visual_style:{type:"string",maxLength:90},
        tone:{type:"string",maxLength:80},
        cta:{type:"string",maxLength:120},
        concept_id:{type:"string",enum:["result-first","object-journey","before-after"]},
        brand_colors:{type:"array",maxItems:6,items:{type:"string",pattern:"^#[0-9a-fA-F]{6}$"}},
        reference_urls:{type:"array",maxItems:5,items:{type:"string",maxLength:350,pattern:"^https://"}},
        restrictions:{type:"array",maxItems:10,items:{type:"string",maxLength:120}},
        voice_mode:{type:"string",enum:["auto","off","pt-BR-female","pt-BR-male"]},
        audience:{type:"string",maxLength:140},
        brand_url:{type:"string",maxLength:350},
        logo_asset_path:{type:"string",maxLength:240},
        duration_seconds:{type:"integer",minimum:10,maximum:40},
        fps:{type:"integer",enum:[24,25,30,50,60]},
        aspect_ratio:{type:"string",enum:["9:16","16:9","1:1"]},
        claims:{type:"array",maxItems:12,items:{type:"object",additionalProperties:false,properties:{text:{type:"string",maxLength:160},source:{type:"string",maxLength:300}},required:["text"]}}
      },required:["brand","idea"]
    }
  },
  ...FRAME_LAB_MCP_TOOLS.filter(tool => tool.name !== "frame_lab_render"),
  ...CUT_MCP_TOOLS
];

function requestToken(request) {
  const header = String(request.headers.authorization ?? "");
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

function tokenMatches(actual, expected) {
  if (!actual || !expected) return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
}

async function requireBearer(request, authenticateBearer) {
  const token = requestToken(request);
  if (authenticateBearer) {
    const authenticated = await authenticateBearer(token);
    if (authenticated) return authenticated;
  }

  const expected = process.env.MEDIAFORGE_MCP_TOKEN ?? "";
  const host = process.env.MEDIAFORGE_HOST ?? "127.0.0.1";
  const loopback = ["127.0.0.1", "localhost", "::1"].includes(host);
  const required = process.env.MEDIAFORGE_REQUIRE_AUTH === "true" || !loopback;

  if (!required) return { scopes: ["videos:read", "videos:write", "offline_access"], legacy: true };
  // OAuth bearer tokens are validated by authenticateBearer above. The
  // static legacy token is optional; if it is absent, an unauthenticated or
  // invalid request is still an authentication challenge (401), not a server
  // configuration failure (500).
  if (!tokenMatches(token, expected)) {
    const error = new Error("MCP authentication required");
    error.code = "MCP_AUTH_REQUIRED";
    error.status = 401;
    throw error;
  }
  return { scopes: ["videos:read", "videos:write", "offline_access"], legacy: true };
}

function protocolVersion(request, params) {
  // MCP 2026-07-28 is stateless: clients advertise their version in
  // request params._meta; legacy clients still use the HTTP header.
  const requested = String(
    params?._meta?.["io.modelcontextprotocol/protocolVersion"]
      ?? request.headers["mcp-protocol-version"]
      ?? params?.protocolVersion
      ?? DEFAULT_PROTOCOL
  );
  return SUPPORTED_PROTOCOLS.has(requested) ? requested : DEFAULT_PROTOCOL;
}

function writeJson(response, status, body, version) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "mcp-protocol-version": version
  });
  response.end(JSON.stringify(body));
}

function writeResult(response, id, result, version) {
  writeJson(response, 200, { jsonrpc: "2.0", id, result }, version);
}

function writeError(response, id, code, message, status, version) {
  writeJson(response, status, {
    jsonrpc: "2.0",
    id,
    error: { code, message }
  }, version);
}

function textResult(value, isError = false, version = DEFAULT_PROTOCOL) {
  return {
    ...(version === MODERN_PROTOCOL ? { resultType: "complete" } : {}),
    content: [{ type: "text", text: JSON.stringify(value) }],
    isError
  };
}

function toolByName(name) {
  return VIDEOS_SECRETS_TOOLS.find((tool) => tool.name === name) ?? null;
}

export async function handleVideosSecretsMcp({
  request,
  response,
  parseBody,
  authenticateBearer
}) {
  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-headers": "Content-Type, Authorization, MCP-Protocol-Version",
      "access-control-allow-methods": "POST, OPTIONS"
    });
    response.end();
    return;
  }

  if (request.method !== "POST") {
    response.writeHead(405, { allow: "POST, OPTIONS" });
    response.end();
    return;
  }

  let body;
  let auth;
  try {
    body = await parseBody(request);
    auth = await requireBearer(request, authenticateBearer);
  } catch (error) {
    const status = error.status ?? 400;
    const version = DEFAULT_PROTOCOL;
    if (status === 401) {
      response.setHeader("www-authenticate", 'Bearer resource_metadata="' + (process.env.MEDIAFORGE_OAUTH_ISSUER ?? "https://mediaforge.salevo.site").replace(/[/]$/, "") + '/.well-known/oauth-protected-resource/mcp", scope="videos:read videos:write"');
    }
    return writeError(response, body?.id ?? null, -32000, error.message, status, version);
  }

  const id = body?.id ?? null;
  const method = String(body?.method ?? "");
  const params = body?.params && typeof body.params === "object" ? body.params : {};
  const version = protocolVersion(request, params);

  try {
    if (method === "initialize") {
      return writeResult(response, id, {
        protocolVersion: version,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "mediaforge", version: "0.4.0" }
      }, version);
    }

    if (method === "notifications/initialized") {
      response.writeHead(202);
      response.end();
      return;
    }

    if (method === "server/discover") {
      // ChatGPT now probes the MCP 2026-07-28 stateless protocol first.
      // A tools/list payload here is invalid and breaks action discovery
      // even after OAuth succeeds. Keep initialize for legacy clients.
      return writeResult(response, id, {
        resultType: "complete",
        supportedVersions: [MODERN_PROTOCOL, ...LEGACY_PROTOCOLS],
        capabilities: { tools: { listChanged: false } },
        _meta: {
          "io.modelcontextprotocol/serverInfo": {
            name: "mediaforge", version: "0.4.0"
          }
        },
        ...NO_CACHE
      }, MODERN_PROTOCOL);
    }

    if (method === "tools/list") {
      return writeResult(response, id, {
        ...(version === MODERN_PROTOCOL ? { resultType: "complete", ...NO_CACHE } : {}),
        tools: VIDEOS_SECRETS_TOOLS
      }, version);
    }

    if (method !== "tools/call") {
      return writeError(response, id, -32601, "Method not found", 404, version);
    }

    const name = String(params.name ?? "");
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    if (!toolByName(name)) {
      return writeError(response, id, -32602, "Unknown tool", 400, version);
    }

    if (CUT_MCP_NAMES.has(name)) {
      const scope = CUT_MCP_READ_TOOLS.has(name) ? "videos:read" : "videos:write";
      if (!auth.scopes.includes(scope))
        return writeError(response, id, -32003, "Insufficient scope: " + scope, 403, version);
      try {
        return writeResult(response, id, textResult(await executeCutMcp(name, args), false, version), version);
      } catch (error) {
        if (!error.status || error.status >= 500) console.error("[cut-mcp]", error?.stack || error);
        return writeResult(response, id, textResult({ ok: false, error: error.code || "CUT_ERROR",
          message: error.status && error.status < 500 ? error.message : "Erro interno no editor de cortes.",
          ...(error.expectedOffset !== undefined ? { expectedOffset: error.expectedOffset } : {}),
          ...(error.revision !== undefined ? { revision: error.revision } : {}) }, true, version), version);
      }
    }

    if (FRAME_LAB_MCP_NAMES.has(name)) {
      const scope = FRAME_LAB_MCP_READ_TOOLS.has(name) ? "videos:read" : "videos:write";
      if (!auth.scopes.includes(scope))
        return writeError(response, id, -32003, "Insufficient Frame Lab scope: "+scope, 403, version);
      // Import the analyzer only for Frame Lab operations, leaving video MCP resilient.
      const { executeFrameLabMcp } = await import("../frame-lab/mcp-actions.mjs");
      const result = await executeFrameLabMcp(name, args, {});
      return writeResult(response, id, textResult(result, false, version), version);
    }

    if (name === "plan_video_from_brief") {
      if (!auth.scopes.includes("videos:read")) return writeError(response, id, -32003, "Insufficient scope", 403, version);
      const plan = planFromShortBrief(args);
      const blueprint = buildOnePromptBlueprint(args);
      return writeResult(response, id, textResult({ ...plan, productionBlueprint:blueprint }, false, version), version);
    }

    return writeError(response, id, -32602, "Unsupported tool", 400, version);
  } catch (error) {
    const status = error.status ?? 400;
    if (status === 401) response.setHeader("www-authenticate", 'Bearer resource_metadata="' + (process.env.MEDIAFORGE_OAUTH_ISSUER ?? "https://mediaforge.salevo.site").replace(/[/]$/, "") + '/.well-known/oauth-protected-resource/mcp", scope="videos:read videos:write"');
    return writeError(response, id, -32603, error.message, status, version);
  }
}
