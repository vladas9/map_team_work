// Authentication helpers: machine bearer tokens (stored as SHA-256 hashes) and
// admin auth (ADMIN_TOKEN bearer, or a Cloudflare Access JWT when configured).

const enc = new TextEncoder();

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(input));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const TOKEN_PREFIX = "ctm_";

export function generateToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return TOKEN_PREFIX + [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function bearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1]!.trim() : null;
}

/** Constant-time comparison (both sides hashed first, so length does not leak). */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

// ---- Cloudflare Access ------------------------------------------------------

type Jwk = JsonWebKey & { kid?: string };
let jwksCache: { domain: string; fetchedAt: number; keys: Jwk[] } | null = null;

function teamOrigin(domain: string): string {
  const d = domain.trim().replace(/\/+$/, "");
  return d.startsWith("http") ? d : `https://${d}`;
}

async function accessKeys(domain: string, force = false): Promise<Jwk[]> {
  const now = Date.now();
  if (!force && jwksCache && jwksCache.domain === domain && now - jwksCache.fetchedAt < 3_600_000) {
    return jwksCache.keys;
  }
  const res = await fetch(`${teamOrigin(domain)}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`access certs: ${res.status}`);
  const body = (await res.json()) as { keys?: Jwk[] };
  jwksCache = { domain, fetchedAt: now, keys: body.keys ?? [] };
  return jwksCache.keys;
}

function b64urlBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export async function verifyAccessJwt(jwt: string, env: Env): Promise<boolean> {
  if (!env.ACCESS_AUD || !env.ACCESS_TEAM_DOMAIN) return false;
  try {
    const parts = jwt.split(".");
    if (parts.length !== 3) return false;
    const header = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[0]!))) as { alg?: string; kid?: string };
    const payload = JSON.parse(new TextDecoder().decode(b64urlBytes(parts[1]!))) as {
      aud?: string | string[]; exp?: number; nbf?: number; iss?: string;
    };
    if (header.alg !== "RS256" || !header.kid) return false;

    let jwk = (await accessKeys(env.ACCESS_TEAM_DOMAIN)).find((k) => k.kid === header.kid);
    if (!jwk) jwk = (await accessKeys(env.ACCESS_TEAM_DOMAIN, true)).find((k) => k.kid === header.kid);
    if (!jwk) return false;

    const key = await crypto.subtle.importKey(
      "jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"],
    );
    const ok = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5", key, b64urlBytes(parts[2]!), enc.encode(`${parts[0]}.${parts[1]}`),
    );
    if (!ok) return false;

    const nowSec = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || payload.exp <= nowSec) return false;
    if (typeof payload.nbf === "number" && payload.nbf > nowSec + 60) return false;
    if (payload.iss !== teamOrigin(env.ACCESS_TEAM_DOMAIN)) return false;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    return aud.includes(env.ACCESS_AUD);
  } catch {
    return false;
  }
}

export function accessConfigured(env: Env): boolean {
  return Boolean(env.ACCESS_AUD && env.ACCESS_TEAM_DOMAIN);
}

function cookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie");
  if (!header) return null;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

/** A valid Cloudflare Access session (header set by Access, or its cookie). */
export async function hasAccessSession(request: Request, env: Env): Promise<boolean> {
  if (!accessConfigured(env)) return false;
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion") ?? cookie(request, "CF_Authorization");
  return jwt ? verifyAccessJwt(jwt, env) : false;
}

/**
 * Admin = valid Access JWT (when ACCESS_AUD + ACCESS_TEAM_DOMAIN are set) or
 * `Authorization: Bearer ${ADMIN_TOKEN}`. `token` lets /ws pass a ?token= value.
 * A machine token never matches either.
 */
export async function isAdmin(request: Request, env: Env, token = bearerToken(request)): Promise<boolean> {
  if (await hasAccessSession(request, env)) return true;
  if (env.ADMIN_TOKEN && token) return safeEqual(token, env.ADMIN_TOKEN);
  return false;
}
