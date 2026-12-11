import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "../src/db.js";
import { matchesDrainToken } from "../src/drain-auth.js";
import { buildInstanceReport, collectTemplateHealth, isAdminOwner, type AdminInstanceRow } from "../src/admin-report.js";

// Fixed read-only views, never arbitrary SQL. Every view answers one question an
// agent actually has to answer, and every one of them returns no token, no
// encrypted value, and nothing belonging to another owner unless the caller's
// own id is an admin id.
const VIEWS = ["instances", "requests", "messages", "credits", "failures"] as const;
type View = (typeof VIEWS)[number];

const isView = (value: string): value is View => (VIEWS as readonly string[]).includes(value);

export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "GET") { res.statusCode = 405; res.end(JSON.stringify({ error: "method_not_allowed" })); return; }
  const url = new URL(String(req.url ?? ""), "https://factory.local");
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? String(value[0] ?? "") : String(value ?? "");
  };
  const supplied = header("authorization");
  const bearer = supplied.startsWith("Bearer ") ? supplied.slice(7) : "";
  if (!matchesDrainToken(bearer, process.env.ADMIN_READ_TOKEN)) {
    res.statusCode = 401; res.end(JSON.stringify({ error: "unauthorized" })); return;
  }
  const view = String(url.searchParams.get("view") ?? "").trim();
  if (!isView(view)) {
    res.statusCode = 400; res.end(JSON.stringify({ error: "unknown_view", views: VIEWS })); return;
  }
  const owner = String(url.searchParams.get("owner") ?? "").trim();
  if (!/^\d{1,20}$/.test(owner)) {
    res.statusCode = 400; res.end(JSON.stringify({ error: "owner_required" })); return;
  }
  const admin = isAdminOwner(owner);
  const publicCode = String(url.searchParams.get("public_code") ?? "").trim();
  const sinceRaw = String(url.searchParams.get("since") ?? "").trim();
  let since: Date | null = null;
  if (sinceRaw) {
    const parsed = new Date(sinceRaw);
    if (!Number.isFinite(parsed.getTime())) { res.statusCode = 400; res.end(JSON.stringify({ error: "invalid_since" })); return; }
    since = parsed;
  }
  const limit = Math.min(Math.max(Number(url.searchParams.get("limit") ?? 20) || 20, 1), 100);
  const ownerId = Number(owner);
  // A non-admin caller is always pinned to their own id, whether or not they
  // passed one, and a public code can only narrow that, never widen it.
  const ownerFilter = admin ? null : ownerId;
  try {
    let rows: any[] = [];
    if (view === "instances") {
      const instances = (await sql`
        SELECT i.owner_telegram_id, i.public_code, i.template_key, i.bot_username, i.status, i.safe_error_code, i.created_at, i.updated_at,
          (SELECT max(m.created_at) FROM factory_request_messages m
            JOIN factory_edit_requests r ON r.id = m.request_id
            WHERE r.owner_telegram_id = i.owner_telegram_id) AS last_message_at,
          (SELECT max(r.updated_at) FROM factory_edit_requests r
            WHERE r.owner_telegram_id = i.owner_telegram_id) AS last_request_at
        FROM factory_instances i
        WHERE (${ownerFilter}::bigint IS NULL OR i.owner_telegram_id = ${ownerFilter}::bigint)
          AND (${publicCode || null}::text IS NULL OR i.public_code = ${publicCode || null}::text)
        ORDER BY i.created_at DESC LIMIT ${limit}
      `) as AdminInstanceRow[];
      const health = await collectTemplateHealth(instances.map((row) => String(row.template_key)));
      rows = buildInstanceReport(instances, health);
    } else if (view === "requests") {
      rows = await sql`
        SELECT r.id, r.public_code, r.owner_telegram_id, r.status, r.payment_source, r.created_at, r.updated_at,
               o.issue_number, left(r.request_text, 500) AS request_text
        FROM factory_edit_requests r
        LEFT JOIN factory_github_edit_outbox o ON o.request_id = r.id
        WHERE (${ownerFilter}::bigint IS NULL OR r.owner_telegram_id = ${ownerFilter}::bigint)
          AND (${publicCode || null}::text IS NULL OR r.public_code = ${publicCode || null}::text)
          AND (${since}::timestamptz IS NULL OR r.created_at >= ${since}::timestamptz)
        ORDER BY r.created_at DESC LIMIT ${limit}
      `;
    } else if (view === "messages") {
      rows = await sql`
        SELECT m.id, r.public_code, m.direction, m.source_key, m.delivery_status, m.attempts, m.last_error,
               m.created_at, m.sent_at, left(m.body_text, 300) AS body_text
        FROM factory_request_messages m
        JOIN factory_edit_requests r ON r.id = m.request_id
        JOIN factory_instances i ON i.id = r.instance_id
        WHERE (${ownerFilter}::bigint IS NULL OR r.owner_telegram_id = ${ownerFilter}::bigint)
          AND (${publicCode || null}::text IS NULL
               OR r.public_code = ${publicCode || null}::text
               OR i.public_code = ${publicCode || null}::text)
          AND (${since}::timestamptz IS NULL OR m.created_at >= ${since}::timestamptz)
        ORDER BY m.created_at DESC LIMIT ${limit}
      `;
    } else if (view === "credits") {
      rows = await sql`
        SELECT l.id, i.public_code, l.owner_telegram_id, l.delta, l.source, l.reference_id, l.actor_telegram_id, l.created_at
        FROM factory_edit_credit_ledger l
        JOIN factory_instances i ON i.id = l.instance_id
        WHERE (${ownerFilter}::bigint IS NULL OR l.owner_telegram_id = ${ownerFilter}::bigint)
          AND (${publicCode || null}::text IS NULL OR i.public_code = ${publicCode || null}::text)
          AND (${since}::timestamptz IS NULL OR l.created_at >= ${since}::timestamptz)
        ORDER BY l.created_at DESC LIMIT ${limit}
      `;
    } else {
      rows = await sql`
        SELECT m.id, r.public_code, r.owner_telegram_id, m.direction, m.delivery_status, m.attempts, m.last_error,
               m.created_at, m.sent_at
        FROM factory_request_messages m
        JOIN factory_edit_requests r ON r.id = m.request_id
        WHERE (m.delivery_status = 'failed' OR m.last_error IS NOT NULL)
          AND (${ownerFilter}::bigint IS NULL OR r.owner_telegram_id = ${ownerFilter}::bigint)
          AND (${publicCode || null}::text IS NULL OR r.public_code = ${publicCode || null}::text)
          AND (${since}::timestamptz IS NULL OR m.created_at >= ${since}::timestamptz)
        ORDER BY m.created_at DESC LIMIT ${limit}
      `;
    }
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify({ view, scope: admin ? "all" : "owner", owner, count: rows.length, rows }));
  } catch (error) {
    console.error("factory_admin_query_failed", { view, errorType: error instanceof Error ? error.name : "unknown" });
    res.statusCode = 500; res.end(JSON.stringify({ error: "temporary_failure" }));
  }
}
