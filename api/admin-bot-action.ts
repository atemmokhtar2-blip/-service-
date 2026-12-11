import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "../src/db.js";
import { matchesDrainToken } from "../src/drain-auth.js";
import { decryptToken } from "../src/security.js";
import { buildTelegramCall, isTelegramAdminAction, webhookChangeAllowed, TELEGRAM_ADMIN_ACTIONS } from "../src/admin-actions.js";

export const config = { api: { bodyParser: false } };

// One instance, one of four Telegram calls, and the token stays here. The
// instance's own encrypted token is decrypted in memory for the call and is
// never returned, logged or written anywhere.
export default async function handler(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "POST") { res.statusCode = 405; res.end(JSON.stringify({ error: "method_not_allowed" })); return; }
  const header = (name: string) => {
    const value = req.headers[name];
    return Array.isArray(value) ? String(value[0] ?? "") : String(value ?? "");
  };
  const supplied = header("authorization");
  const bearer = supplied.startsWith("Bearer ") ? supplied.slice(7) : "";
  if (!matchesDrainToken(bearer, process.env.ADMIN_READ_TOKEN)) {
    res.statusCode = 401; res.end(JSON.stringify({ error: "unauthorized" })); return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += part.length;
    if (size > 16 * 1024) { res.statusCode = 413; res.end(JSON.stringify({ error: "too_large" })); return; }
    chunks.push(part);
  }
  let payload: any = null;
  try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { payload = null; }
  if (!payload || typeof payload !== "object") { res.statusCode = 400; res.end(JSON.stringify({ error: "invalid_body" })); return; }
  const action = payload.action;
  if (!isTelegramAdminAction(action)) {
    res.statusCode = 400; res.end(JSON.stringify({ error: "unknown_action", actions: TELEGRAM_ADMIN_ACTIONS })); return;
  }
  const publicCode = String(payload.public_code ?? "").trim();
  if (!publicCode) { res.statusCode = 400; res.end(JSON.stringify({ error: "public_code_required" })); return; }
  try {
    const rows = await sql`
      SELECT public_code, bot_username, status, encrypted_token
      FROM factory_instances WHERE public_code=${publicCode} LIMIT 1
    `;
    if (!rows.length) { res.statusCode = 404; res.end(JSON.stringify({ error: "instance_not_found" })); return; }
    const instance = rows[0];
    const encrypted = String(instance.encrypted_token ?? "");
    if (!encrypted) {
      console.warn("factory_admin_bot_action", { publicCode, action, ok: false, reason: "no_token_stored" });
      res.statusCode = 409; res.end(JSON.stringify({ error: "no_token_stored" })); return;
    }
    const token = decryptToken(encrypted);
    let call;
    try {
      call = buildTelegramCall(action, token, {
        publicBaseUrl: process.env.PUBLIC_BASE_URL,
        webhookSecret: process.env.TELEGRAM_WEBHOOK_SECRET,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "call_not_buildable";
      console.error("factory_admin_bot_action", { publicCode, action, ok: false, reason });
      res.statusCode = 409; res.end(JSON.stringify({ error: reason })); return;
    }
    // A copy's webhook is often its own app, not the factory. Check what is
    // registered before touching it, and never move a working one.
    if (action === "setWebhook") {
      const current = await fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`, { signal: AbortSignal.timeout(8_000) })
        .then((r) => r.json() as Promise<{ result?: { url?: string } }>)
        .then((body) => String(body?.result?.url ?? ""))
        .catch(() => null);
      const target = String((call.body as { url?: string } | undefined)?.url ?? "");
      const decision = webhookChangeAllowed(current, target);
      if (!decision.allowed) {
        console.warn("factory_admin_bot_action", { publicCode, action, ok: false, reason: decision.reason });
        res.statusCode = 409;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: decision.reason, current_url: current, requested_url: target }));
        return;
      }
    }
    const response = await fetch(call.url, {
      method: call.method,
      ...(call.body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(call.body) } : {}),
      signal: AbortSignal.timeout(10_000),
    });
    const body = await response.json().catch(() => null) as { ok?: boolean; result?: unknown; description?: string } | null;
    // The token is in the URL, so nothing from the URL is ever echoed back.
    console.info("factory_admin_bot_action", { publicCode, action, ok: Boolean(body?.ok), httpStatus: response.status });
    res.statusCode = 200;
    res.setHeader("content-type", "application/json");
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify({
      public_code: publicCode,
      bot_username: instance.bot_username ?? null,
      action,
      telegram_ok: Boolean(body?.ok),
      http_status: response.status,
      description: body?.description ?? null,
      result: body?.result ?? null,
    }));
  } catch (error) {
    console.error("factory_admin_bot_action", { publicCode, action, ok: false, errorType: error instanceof Error ? error.name : "unknown" });
    res.statusCode = 500; res.end(JSON.stringify({ error: "temporary_failure" }));
  }
}
