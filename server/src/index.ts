// Worker entry: routing for /mcp, /ws, /api and /panel. All state lives in the
// Coordinator Durable Object; this file only authenticates and forwards.

import { accessConfigured, bearerToken, generateToken, hasAccessSession, isAdmin, sha256Hex } from "./auth";
import { Coordinator } from "./coordinator";
import { TeamMcp, type McpProps } from "./mcp";

export { Coordinator, TeamMcp };

const mcpHandler = TeamMcp.serve("/mcp", { binding: "MCP_OBJECT" });

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers },
  });
}
const unauthorized = (message: string) => json(401, { error: "unauthorized", message }, { "WWW-Authenticate": "Bearer" });

function coordinator(env: Env) {
  return env.COORDINATOR.get(env.COORDINATOR.idFromName("main"));
}

async function handleApi(request: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname.slice("/api".length) || "/";
  const adminPath = path === "/admin" || path.startsWith("/admin/");
  const query = Object.fromEntries(url.searchParams);
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const bodyText = hasBody ? await request.text() : null;
  if (bodyText && bodyText.length > 1_000_000) return json(413, { error: "too_large", message: "request body too large" });
  const stub = coordinator(env);

  if (adminPath) {
    if (!(await isAdmin(request, env))) return unauthorized("admin credentials required");
    if (request.method === "POST" && path === "/admin/machines") {
      // The plaintext token exists only in this response; the DO stores its hash.
      let name: unknown;
      try { name = JSON.parse(bodyText || "{}")?.name; } catch { return json(400, { error: "bad_request", message: "body is not valid JSON" }); }
      const token = generateToken();
      const res = await stub.createMachineWithHash(name, token, await sha256Hex(token));
      return json(res.status, res.json);
    }
    const res = await stub.http({ admin: true }, request.method, path, query, bodyText);
    return json(res.status, res.json);
  }

  const token = bearerToken(request);
  if (!token) return unauthorized("machine token required");
  const res = await stub.http({ tokenHash: await sha256Hex(token) }, request.method, path, query, bodyText);
  return json(res.status, res.json, res.status === 401 ? { "WWW-Authenticate": "Bearer" } : {});
}

async function handleWs(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return json(426, { error: "upgrade_required", message: "/ws is a WebSocket endpoint" });
  }
  const token = bearerToken(request) ?? url.searchParams.get("token");
  let who: string | null = null;
  if (token) {
    const machine = await coordinator(env).authMachine(await sha256Hex(token));
    if (machine) who = machine.id;
  }
  if (!who && (await isAdmin(request, env, token))) who = "admin"; // panel clients
  if (!who) return unauthorized("machine or admin credentials required");

  const headers = new Headers(request.headers);
  headers.delete("Authorization");
  headers.set("x-team-auth", who); // trusted: only this Worker can reach the DO
  const clean = new URL(url);
  clean.searchParams.delete("token");
  return coordinator(env).fetch(new Request(clean, { headers, method: request.method }));
}

async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const token = bearerToken(request);
  const machine = token ? await coordinator(env).authMachine(await sha256Hex(token)) : null;
  if (!machine) return unauthorized("machine token required");
  // McpAgent copies ctx.props into the session's Durable Object (this.props).
  const props: McpProps = { machineId: machine.id, machineName: machine.name };
  (ctx as { props: unknown }).props = props;
  return mcpHandler.fetch(request, env, ctx);
}

async function handlePanel(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return json(405, { error: "method_not_allowed", message: "GET only" });
  // The panel is static files without data; every /api/admin call is checked.
  // With Cloudflare Access configured the files themselves also require a session.
  if (accessConfigured(env) && !(await hasAccessSession(request, env)) && !(await isAdmin(request, env))) {
    return unauthorized("Cloudflare Access session required");
  }
  if (url.pathname === "/panel") return Response.redirect(new URL("/panel/" + url.search, url).toString(), 302);
  const assetUrl = new URL(url);
  assetUrl.pathname = url.pathname.slice("/panel".length) || "/";
  const res = await env.ASSETS.fetch(new Request(assetUrl, { method: request.method, headers: request.headers }));
  if (res.status === 404) return json(404, { error: "not_found", message: "panel file not found" });
  const location = res.headers.get("Location");
  if (res.status >= 300 && res.status < 400 && location?.startsWith("/")) {
    const headers = new Headers(res.headers);
    headers.set("Location", "/panel" + location);
    return new Response(null, { status: res.status, headers });
  }
  return res;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const p = url.pathname;
    try {
      if (p === "/mcp" || p.startsWith("/mcp/")) return await handleMcp(request, env, ctx);
      if (p === "/ws") return await handleWs(request, env, url);
      if (p === "/api" || p.startsWith("/api/")) return await handleApi(request, env, url);
      if (p === "/panel" || p.startsWith("/panel/")) return await handlePanel(request, env, url);
      if (p === "/") return json(200, { name: "claude-team", endpoints: ["/api", "/mcp", "/ws", "/panel"] });
      return json(404, { error: "not_found", message: `no route ${p}` });
    } catch (e) {
      console.error("worker error", e);
      return json(500, { error: "internal", message: String((e as Error)?.message ?? e) });
    }
  },
} satisfies ExportedHandler<Env>;
