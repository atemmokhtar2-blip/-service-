// GitHub Actions identity, verified without a shared secret.
//
// The reply bridge needs a clock, and the clock must not need a secret copied
// between systems. A workflow can ask GitHub for a short-lived OIDC token; that
// token is signed by GitHub and names the repository it was issued to. Verify
// the signature against GitHub's published keys and the repository claim, and
// the caller is proven to be a job in this repository — no secret to store,
// rotate or leak.
//
// Nothing here is trusted from the token's contents alone: the signature is
// checked against GitHub's JWKS, and issuer, audience and expiry are enforced.

import { createPublicKey, verify as cryptoVerify } from "node:crypto";

export const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const GITHUB_OIDC_JWKS_URL = `${GITHUB_OIDC_ISSUER}/.well-known/jwks`;
export const BRIDGE_OIDC_AUDIENCE = "factory-bridge";
// The repositories whose workflows may drain the bridge. The factory's own repo
// keeps the clock, and the requests repo fires the moment a reply comment
// lands there, which is the fast path. Overridable, but this list is the answer
// unless someone says otherwise.
export const DEFAULT_BRIDGE_REPOSITORIES = [
  "atemmokhtar2-blip/-service-",
  "atemmokhtar2-blip/Aat-EDIT-REQUESTS",
];
export const DEFAULT_BRIDGE_REPOSITORY = DEFAULT_BRIDGE_REPOSITORIES[0];
export const JWKS_TTL_MS = 10 * 60_000;

type Jwk = { kid?: string; kty?: string; n?: string; e?: string; alg?: string };
export type OidcOptions = {
  jwks?: () => Promise<Jwk[]>;
  audience?: string;
  /** One repository, kept for callers that pin a single one. */
  repository?: string;
  /** The repositories allowed to drain the bridge. */
  repositories?: string[];
  now?: () => number;
};

// A comma-separated BRIDGE_OIDC_REPOSITORY wins over the built-in list, so an
// operator can narrow or widen it without a code change.
function allowedRepositories(options: OidcOptions): string[] {
  if (options.repositories?.length) return options.repositories.map((value) => String(value).trim()).filter(Boolean);
  if (options.repository) return [String(options.repository).trim()].filter(Boolean);
  const fromEnv = String(process.env.BRIDGE_OIDC_REPOSITORY ?? "").split(",").map((value) => value.trim()).filter(Boolean);
  return fromEnv.length ? fromEnv : DEFAULT_BRIDGE_REPOSITORIES;
}

let cachedKeys: { at: number; keys: Jwk[] } | null = null;

async function fetchJwks(): Promise<Jwk[]> {
  if (cachedKeys && Date.now() - cachedKeys.at < JWKS_TTL_MS) return cachedKeys.keys;
  const response = await fetch(GITHUB_OIDC_JWKS_URL, { signal: AbortSignal.timeout(4_000) });
  if (!response.ok) throw new Error("github_jwks_unavailable");
  const body = await response.json() as { keys?: Jwk[] };
  const keys = Array.isArray(body.keys) ? body.keys : [];
  cachedKeys = { at: Date.now(), keys };
  return keys;
}

export function resetJwksCache(): void {
  cachedKeys = null;
}

function decodeSegment(segment: string): any {
  return JSON.parse(Buffer.from(segment.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
}

export async function verifyGitHubActionsToken(token: unknown, options: OidcOptions = {}): Promise<boolean> {
  if (typeof token !== "string" || token.length < 40 || token.length > 4096) return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  let header: any;
  let payload: any;
  try {
    header = decodeSegment(parts[0]);
    payload = decodeSegment(parts[1]);
  } catch {
    return false;
  }
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string") return false;
  if (!payload || typeof payload !== "object") return false;
  if (payload.iss !== GITHUB_OIDC_ISSUER) return false;
  const expectedAudience = options.audience ?? BRIDGE_OIDC_AUDIENCE;
  if (payload.aud !== expectedAudience) return false;
  const allowed = allowedRepositories(options);
  if (!allowed.length) return false;
  if (typeof payload.repository !== "string" || !allowed.includes(payload.repository)) return false;
  const nowSeconds = Math.floor((options.now ? options.now() : Date.now()) / 1000);
  if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) <= nowSeconds) return false;
  let keys: Jwk[];
  try {
    keys = await (options.jwks ? options.jwks() : fetchJwks());
  } catch {
    return false;
  }
  const jwk = keys.find((key) => key?.kid === header.kid);
  if (!jwk || jwk.kty !== "RSA" || !jwk.n || !jwk.e) return false;
  try {
    const key = createPublicKey({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" } as any);
    return cryptoVerify(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      key,
      Buffer.from(parts[2].replace(/-/g, "+").replace(/_/g, "/"), "base64"),
    );
  } catch {
    return false;
  }
}
