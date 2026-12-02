// MediaForge — online video editor (100% server-side, no Windows worker).
// Routes: /cortes editor + /api/cut/*, Frame Lab analysis, MCP (/mcp),
// OAuth 2.1, admin panel and health.
import { createServer } from "node:http";
import { handleCutStudioHttp, handleCutSignedDownload, cutHealth, bootCutStudio } from "./cut/cut-http.mjs";
import { handleVideosSecretsMcp } from "./videos-secrets-mcp.mjs";
import { authenticateBearer, handleOAuth } from "./oauth.mjs";
import { handlePanel, isAdminSession } from "./panel.mjs";

const host = process.env.MEDIAFORGE_HOST ?? (process.env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1");
const port = Number(process.env.MEDIAFORGE_PORT ?? process.env.PORT ?? 8787);
const MAX_BODY_BYTES = 26 * 1024 * 1024;

function send(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body, null, 2));
}

async function readRawBody(request) {
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
    if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) throw new Error("request body too large");
  }
  return raw;
}
async function parseBody(request) {
  return JSON.parse((await readRawBody(request)) || "{}");
}

// Frame Lab only analyses references now; rendering reconstructions needed the
// retired Windows worker, so it reports the queue as unavailable.
const noRenderQueue = { createJob: undefined, getJob: async () => null, getWorkerStatus: async () => ({ online: false, renderer: "removed" }) };

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://" + (request.headers.host ?? "localhost"));
    if (await handleCutSignedDownload({ request, response, url })) return;
    if (await handleCutStudioHttp({ request, response, url, isAdminSession })) return;

    if (url.pathname === "/editor" || url.pathname.startsWith("/editor/") || url.pathname === "/studio" || url.pathname.startsWith("/studio/")) {
      response.writeHead(301, { location: "/cortes" });
      return response.end();
    }

    if (url.pathname === "/frame-lab" || url.pathname.startsWith("/frame-lab/")) {
      try {
        const { handleFrameLab } = await import("../frame-lab/handler.mjs");
        await handleFrameLab({ request, response, url, isAdminSession, ...noRenderQueue });
      } catch (error) {
        console.error("Frame Lab integrated handler failed:", error?.stack || error);
        if (!response.headersSent) send(response, 503, { ok: false, error: "FRAME_LAB_UNAVAILABLE" });
        else response.destroy();
      }
      return;
    }

    if (url.pathname === "/mcp") {
      return handleVideosSecretsMcp({ request, response, parseBody, authenticateBearer });
    }

    if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp") {
      return handleOAuth({ request, response, route: "resource", readRawBody, isAdminSession });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return handleOAuth({ request, response, route: "server", readRawBody, isAdminSession });
    }
    if (url.pathname === "/oauth/register" || url.pathname === "/oauth/authorize" || url.pathname === "/oauth/token") {
      return handleOAuth({ request, response, route: url.pathname.split("/").filter(Boolean)[1], readRawBody, isAdminSession });
    }

    if (url.pathname === "/" || url.pathname === "/dashboard" || url.pathname === "/admin-reset" || url.pathname.startsWith("/api/")) {
      return handlePanel({ request, response, parseBody });
    }

    if (request.method === "GET" && url.pathname === "/health") {
      response.setHeader("cache-control", "no-store, max-age=0");
      return send(response, 200, { ok: true, service: "mediaforge", renderer: "ffmpeg-server", cutRenderer: cutHealth() });
    }

    return send(response, 404, { ok: false, error: "not_found" });
  } catch (error) {
    const status = error.status ?? (error.code === "ENOENT" ? 404 : 400);
    return send(response, status, { ok: false, error: error.message });
  }
});

bootCutStudio();
if (process.env.UNIFIC_EMBEDDED !== "1") server.listen(port, host, () => {
  console.log("MediaForge listening on http://" + host + ":" + port);
});

// In-process bridge for the single Unific Media Browser connector.
// This function MUST only be called after the Browser relay has validated
// a browser:control OAuth bearer token. It is never mounted as an HTTP route.
// The public MediaForge /mcp route keeps its independent OAuth enforcement.
export async function handleUnifiedMediaMcp({ request, response }) {
  return handleVideosSecretsMcp({ request, response, parseBody, authenticateBearer: async () => ({ scopes: ["videos:read", "videos:write"] }) });
}

export { server };
