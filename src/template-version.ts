// The code version a customer's bot was running when they asked for an edit.
//
// Instances are not separate deployments: every instance of a template runs
// the same deployed code, so there is no per-instance version to read. What
// can be read is the template repository's default-branch head at the moment
// the request is created, and that is what this records. It answers "which
// code was this person looking at when they asked", and it still answers it
// after the template is redeployed.
//
// The read is best effort on purpose. A request must never fail because
// GitHub was slow, so a failed read stores nothing and the issue says the
// version is unknown.

import { getTemplateDefinition } from "./engines/template_registry.js";

type Query = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;
type Fetcher = typeof fetch;

export type TemplateVersion = {
  repo: string;
  branch: string;
  commit: string;
  shortCommit: string;
  committedAt: string | null;
};

export type EditScope = "instance" | "template";

// An edit belongs to the instance whose owner asked for it unless the change
// is explicitly made template-wide, so this is the default and the only value
// the request path writes today.
export const DEFAULT_EDIT_SCOPE: EditScope = "instance";

const CACHE_TTL_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 2_500;
const cache = new Map<string, { at: number; value: TemplateVersion | null }>();

export function resetTemplateVersionCache(): void {
  cache.clear();
}

export function isValidEditScope(value: unknown): value is EditScope {
  return value === "instance" || value === "template";
}

export async function readTemplateVersion(
  templateKey: string,
  fetcher: Fetcher = fetch,
  now: number = Date.now(),
): Promise<TemplateVersion | null> {
  const definition = getTemplateDefinition(templateKey);
  const repo = definition?.repo ?? "";
  if (!repo) return null;
  const branch = definition?.branch ?? "main";
  const cacheKey = `${repo}@${branch}`;
  const cached = cache.get(cacheKey);
  if (cached && now - cached.at < CACHE_TTL_MS) return cached.value;

  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  // Public template repositories need no token. A private one needs a
  // read-only token; without it the read fails and the version stays unknown
  // rather than being guessed.
  const token = (process.env.GITHUB_REPO_READ_TOKEN ?? "").trim();
  if (token) headers.authorization = `Bearer ${token}`;

  let value: TemplateVersion | null = null;
  try {
    const response = await fetcher(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.ok) {
      const payload: any = await response.json();
      const commit = typeof payload?.sha === "string" ? payload.sha.trim() : "";
      if (/^[0-9a-f]{7,40}$/i.test(commit)) {
        const rawDate = payload?.commit?.committer?.date ?? payload?.commit?.author?.date;
        const parsed = typeof rawDate === "string" ? Date.parse(rawDate) : NaN;
        value = {
          repo,
          branch,
          commit: commit.toLowerCase(),
          shortCommit: commit.slice(0, 7).toLowerCase(),
          committedAt: Number.isFinite(parsed) ? new Date(parsed).toISOString() : null,
        };
      }
    }
  } catch {
    value = null;
  }
  cache.set(cacheKey, { at: now, value });
  return value;
}

// Written right after the request row is created. A null version is a normal
// outcome (GitHub unreachable, private repo without a token) and is stored as
// NULL so the issue can say the version is unknown instead of inventing one.
export async function snapshotRequestOrigin(
  db: Query,
  requestId: string,
  version: TemplateVersion | null,
  scope: EditScope = DEFAULT_EDIT_SCOPE,
): Promise<boolean> {
  const rows = await db`
    UPDATE factory_edit_requests
    SET scope=${isValidEditScope(scope) ? scope : DEFAULT_EDIT_SCOPE},
      template_repo=${version?.repo ?? null},
      template_commit=${version?.commit ?? null},
      template_commit_at=${version?.committedAt ?? null}::timestamptz,
      updated_at=NOW()
    WHERE id=${requestId}::uuid
    RETURNING id
  `;
  return rows.length > 0;
}
