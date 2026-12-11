import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "../src/db.js";
import { verifyServiceSignature } from "../src/security.js";
import { matchesDrainToken } from "../src/drain-auth.js";
import { buildInstanceReport, isAdminOwner, templateOrigin, type AdminInstanceRow, type InstanceHealth } from "../src/admin-report.js";
import { getTemplateDefinition } from "../src/engines/template_registry.js";

export const ADMIN_INSTANCES_PATH = "/api/admin-instances";

// Read-only facts for the agent: which copies exist, what state each is in, when
// it was last touched, and whether the app behind it answers. Signed exactly
// like the other service endpoints, and it returns nothing secret: no token, no
// encrypted value, no owner chat id beyond the id the caller asked about.
//
// The query string is part of the signed path, so ?owner cannot be swapped by
// anyone who can only replay a signature.
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "GET") { res.statusCode = 405; res.end(JSON.stringify({ error: "method_not_allowed" })); return; }
  const url = new URL(String(req.url ?? ""), "https://factory.local");
  const path = `${url.pathname}${url.search}`;
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? String(value[0] ?? "") : String(value ?? "");
  };
  // Two ways in, and neither one needs a secret copied by hand into a chat. A
  // service signs the request; an agent holds a read token in its vault, the
  // same kind of credential as the drain token, compared in constant time.
  const supplied = header("authorization");
  const bearer = supplied.startsWith("Bearer ") ? supplied.slice(7) : "";
  const tokenOk = matchesDrainToken(bearer, process.env.ADMIN_READ_TOKEN);
  const signedOk = !tokenOk && verifyServiceSignature(header("x-factory-timestamp"), header("x-factory-signature"), "GET", path, "");
  if (!tokenOk && !signedOk) {
    res.statusCode = 401; res.end(JSON.stringify({ error: "unauthorized" })); return;
  }
  const ownerParam = String(url.searchParams.get("owner") ?? "").trim();
  if (!/^\d{1,20}$/.test(ownerParam)) {
    res.statusCode = 400; res.end(JSON.stringify({ error: "owner_required" })); return;
  }
  const scope = isAdminOwner(ownerParam) ? "all" : "owner";
  try {
    const rows = (scope === "all"
      ? await sql`
          SELECT i.owner_telegram_id, i.public_code, i.template_key, i.bot_username, i.status, i.safe_error_code, i.created_at, i.updated_at,
            (SELECT max(m.created_at) FROM factory_request_messages m
              JOIN factory_edit_requests r ON r.id = m.request_id
              WHERE r.owner_telegram_id = i.owner_telegram_id) AS last_message_at,
            (SELECT max(r.updated_at) FROM factory_edit_requests r
              WHERE r.owner_telegram_id = i.owner_telegram_id) AS last_request_at
          FROM factory_instances i
          ORDER BY i.owner_telegram_id, i.created_at DESC
        `
      : await sql`
          SELECT i.owner_telegram_id, i.public_code, i.template_key, i.bot_username, i.status, i.safe_error_code, i.created_at, i.updated_at,
            (SELECT max(m.created_at) FROM factory_request_messages m
              JOIN factory_edit_requests r ON r.id = m.request_id
              WHERE r.owner_telegram_id = i.owner_telegram_id) AS last_message_at,
            (SELECT max(r.updated_at) FROM factory_edit_requests r
              WHERE r.owner_telegram_id = i.owner_telegram_id) AS last_request_at
          FROM factory_instances i
          WHERE i.owner_telegram_id = ${Number(ownerParam)}
          ORDER BY i.created_at DESC
        `) as AdminInstanceRow[];
    // One health check per distinct template: instances of a template share the
    // same deployment, so checking it once per template is the truth, not a
    // shortcut.
    const templates = [...new Set(rows.map((row) => String(row.template_key)))];
    const health: Record<string, InstanceHealth> = {};
    await Promise.all(templates.map(async (templateKey) => {
      const origin = templateOrigin(templateKey);
      if (!origin) { health[templateKey] = { url: null, status: null, ms: null, ok: false, error: "url_unknown" }; return; }
      const definition = getTemplateDefinition(templateKey) as { readiness?: { kind?: string; path?: string; timeoutMs?: number } } | null;
      const readiness = definition?.readiness;
      const target = readiness?.kind === "http-json" && readiness.path ? `${origin}${readiness.path}` : `${origin}/`;
      const started = Date.now();
      try {
        const response = await fetch(target, { method: "GET", signal: AbortSignal.timeout(Math.min(readiness?.timeoutMs ?? 5000, 8000)) });
        // "Answers" is the question, not "the root path exists": a template that
        // serves nothing at / still answers 404, and calling that down would be a
        // wrong answer to "why is my bot not running". A 5xx or no response at
        // all is the deployment being unwell.
        health[templateKey] = { url: origin, status: response.status, ms: Date.now() - started, ok: response.status < 500 };
      } catch (error) {
        const cause = (error as { cause?: { code?: string } })?.cause;
        health[templateKey] = { url: origin, status: null, ms: Date.now() - started, ok: false, error: cause?.code ?? (error instanceof Error ? error.name : "fetch_failed") };
      }
    }));
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify({
      scope,
      owner: ownerParam,
      generated_at: new Date().toISOString(),
      instances: buildInstanceReport(rows, health),
    }));
  } catch (error) {
    console.error("factory_admin_instances_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    res.statusCode = 500; res.end(JSON.stringify({ error: "temporary_failure" }));
  }
}
