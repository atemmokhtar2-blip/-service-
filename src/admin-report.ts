// The facts an agent needs to answer "which of my bots are running, and why are
// the others not" without asking the owner for names. Read-only, and it never
// carries a token, an encrypted value or anything the owner could not be told.

import { getTemplateDefinition } from "./engines/template_registry.js";

type Fetcher = typeof fetch;

export type AdminInstanceRow = {
  owner_telegram_id: number | string;
  public_code: string | null;
  template_key: string;
  bot_username: string | null;
  status: string;
  safe_error_code?: string | null;
  created_at: string | Date | null;
  updated_at: string | Date | null;
  last_message_at?: string | Date | null;
  last_request_at?: string | Date | null;
};

export type InstanceHealth = {
  url: string | null;
  status: number | null;
  ms: number | null;
  ok: boolean;
  error?: string;
};

export type InstanceReport = {
  public_code: string | null;
  owner: string;
  template: string;
  template_title: string | null;
  bot_username: string | null;
  status: string;
  error: string | null;
  created_at: string | null;
  last_activity: string | null;
  url: string | null;
  health: { status: number | null; ms: number | null; ok: boolean; error?: string };
};

const iso = (value: string | Date | null | undefined): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
};

// Every instance of a template runs the same deployment, so the URL belongs to
// the template, not to the instance. It is read from the env var the registry
// names for that template, and only its origin is reported.
export function templateOrigin(templateKey: string, env: Record<string, string | undefined> = process.env): string | null {
  const definition = getTemplateDefinition(templateKey) as { provisionUrlEnv?: string } | null;
  const raw = definition?.provisionUrlEnv ? String(env[definition.provisionUrlEnv] ?? "").trim() : "";
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

export function templateTitle(templateKey: string): string | null {
  const definition = getTemplateDefinition(templateKey) as { title?: string } | null;
  return definition?.title ?? null;
}

export function buildInstanceReport(
  rows: AdminInstanceRow[],
  health: Record<string, InstanceHealth>,
): InstanceReport[] {
  return rows.map((row) => {
    const templateKey = String(row.template_key);
    const templateHealth = health[templateKey] ?? { url: null, status: null, ms: null, ok: false, error: "not_checked" };
    const activity = [iso(row.updated_at), iso(row.last_message_at), iso(row.last_request_at)]
      .filter((value): value is string => Boolean(value))
      .sort()
      .pop() ?? iso(row.created_at);
    return {
      public_code: row.public_code ? String(row.public_code) : null,
      owner: String(row.owner_telegram_id),
      template: templateKey,
      template_title: templateTitle(templateKey),
      bot_username: row.bot_username ? String(row.bot_username) : null,
      status: String(row.status),
      error: row.safe_error_code ? String(row.safe_error_code) : null,
      created_at: iso(row.created_at),
      last_activity: activity,
      url: templateHealth.url,
      health: {
        status: templateHealth.status,
        ms: templateHealth.ms,
        ok: templateHealth.ok,
        ...(templateHealth.error ? { error: templateHealth.error } : {}),
      },
    };
  });
}

// Admin ids are the owner ids the factory already treats as admin everywhere
// else, so the read endpoint does not invent a second notion of who is admin.
export function isAdminOwner(ownerId: number | string, env: Record<string, string | undefined> = process.env): boolean {
  const wanted = String(ownerId).trim();
  if (!wanted) return false;
  return String(env.FACTORY_ADMIN_IDS ?? "")
    .split(",")
    .map((value) => value.trim())
    .some((value) => value === wanted);
}

// One health check per template, because every instance of a template runs the
// same deployment. Shared by both admin reads so they can never disagree about
// whether a copy's app answers.
export async function collectTemplateHealth(
  templateKeys: string[],
  fetcher: Fetcher = fetch,
  env: Record<string, string | undefined> = process.env,
): Promise<Record<string, InstanceHealth>> {
  const health: Record<string, InstanceHealth> = {};
  const unique = [...new Set(templateKeys.map((key) => String(key)))];
  await Promise.all(unique.map(async (templateKey) => {
    const origin = templateOrigin(templateKey, env);
    if (!origin) { health[templateKey] = { url: null, status: null, ms: null, ok: false, error: "url_unknown" }; return; }
    const definition = getTemplateDefinition(templateKey) as { readiness?: { kind?: string; path?: string; timeoutMs?: number } } | null;
    const readiness = definition?.readiness;
    const target = readiness?.kind === "http-json" && readiness.path ? `${origin}${readiness.path}` : `${origin}/`;
    const started = Date.now();
    try {
      const response = await fetcher(target, { method: "GET", signal: AbortSignal.timeout(Math.min(readiness?.timeoutMs ?? 5000, 8000)) });
      health[templateKey] = { url: origin, status: response.status, ms: Date.now() - started, ok: response.status < 500 };
    } catch (error) {
      const cause = (error as { cause?: { code?: string } })?.cause;
      health[templateKey] = { url: origin, status: null, ms: Date.now() - started, ok: false, error: cause?.code ?? (error instanceof Error ? error.name : "fetch_failed") };
    }
  }));
  return health;
}
