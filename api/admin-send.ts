import type { IncomingMessage, ServerResponse } from "node:http";
import { sql } from "../src/db.js";
import { matchesDrainToken } from "../src/drain-auth.js";
import { sanitizeRequestText } from "../src/intake-gate.js";
import { sendMessage } from "../src/telegram.js";
import { claimAdminSend, claimReplyDelivery, ensureAdminSendSchema, finishReplyDelivery, readAdminSend, recordAdminSend } from "../src/admin-send-store.js";
import { activeOwnerThread } from "../src/request-bridge.js";

export const config = { api: { bodyParser: false } };
const MAX_SEND_TEXT = 3000;

// The short path for a reply the agent has already written: straight to the
// owner's chat with the factory bot. The GitHub comment stays the record and the
// drain stays the fallback; this only removes the wait. The text is redacted the
// same way as everything else, never logged beyond its length, and one
// idempotency key can never produce two messages.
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
    if (size > 32 * 1024) { res.statusCode = 413; res.end(JSON.stringify({ error: "too_large" })); return; }
    chunks.push(part);
  }
  let payload: any = null;
  try { payload = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { payload = null; }
  if (!payload || typeof payload !== "object") { res.statusCode = 400; res.end(JSON.stringify({ error: "invalid_body" })); return; }
  const owner = Number(payload.owner);
  if (!Number.isSafeInteger(owner) || owner <= 0) { res.statusCode = 400; res.end(JSON.stringify({ error: "owner_required" })); return; }
  const key = String(payload.idempotency_key ?? "").trim();
  if (!/^[A-Za-z0-9_:.-]{8,120}$/.test(key)) { res.statusCode = 400; res.end(JSON.stringify({ error: "idempotency_key_required" })); return; }
  const sanitized = sanitizeRequestText(String(payload.text ?? ""));
  const text = sanitized.text.slice(0, MAX_SEND_TEXT);
  if (!text) { res.statusCode = 400; res.end(JSON.stringify({ error: "empty_text" })); return; }
  const token = (process.env.FACTORY_BOT_TOKEN ?? "").trim();
  if (!token) { res.statusCode = 409; res.end(JSON.stringify({ error: "factory_bot_token_missing" })); return; }
  try {
    await ensureAdminSendSchema(sql);
    const claimed = await claimAdminSend(sql, { key, owner });
    if (!claimed) {
      // Already sent, or already being sent. Answer with what was recorded and
      // never send again.
      const existing = await readAdminSend(sql, key);
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify({
        delivered: Boolean(existing?.delivered),
        duplicate: true,
        telegram_message_id: existing?.telegram_message_id ? Number(existing.telegram_message_id) : null,
        ms: existing?.duration_ms ?? null,
        ...(existing?.error ? { error: existing.error } : {}),
      }));
      return;
    }
    // The drain would deliver this same reply from the GitHub comment, keyed by
    // the comment id. Claiming that row first is what makes one reply one
    // message whichever path gets there first: whoever claims it sends, the
    // other sees it already taken.
    const commentId = /^gh:(\d{1,20})$/.exec(key) ? Number(key.slice(3)) : null;
    let messageRowId: number | null = null;
    if (commentId) {
      const thread = await activeOwnerThread(sql, owner);
      if (thread) {
        const claim = await claimReplyDelivery(sql, { requestId: thread.requestId, sourceKey: key, text, commentId });
        if (!claim.owned) {
          console.info("factory_admin_send", { owner, key, delivered: claim.state === "sent", duplicate: true, state: claim.state });
          res.statusCode = 200;
          res.setHeader("content-type", "application/json");
          res.setHeader("cache-control", "no-store");
          res.end(JSON.stringify({ delivered: claim.state === "sent", duplicate: true, reason: `already_${claim.state}` }));
          return;
        }
        messageRowId = claim.messageRowId;
      }
    }
    const started = Date.now();
    try {
      const sent = await sendMessage(token, owner, text);
      const ms = Date.now() - started;
      await recordAdminSend(sql, { key, delivered: true, messageId: Number(sent.message_id) || null, error: null, ms });
      if (messageRowId) await finishReplyDelivery(sql, { messageRowId, delivered: true, error: null });
      console.info("factory_admin_send", { owner, key, delivered: true, ms, length: text.length, redacted: sanitized.tokensRedacted });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify({ delivered: true, duplicate: false, telegram_message_id: sent.message_id, ms }));
    } catch (error) {
      const ms = Date.now() - started;
      const raw = error instanceof Error ? error.message : String(error);
      const telegram = raw.match(/^telegram_([a-zA-Z]+)_failed_(\d+)(?::(.*))?$/);
      const code = telegram ? `telegram_${telegram[1]}_failed_${telegram[2]}` : "send_failed";
      const detail = (telegram?.[3] ?? raw).replace(/[\u0000-\u001f]/g, " ").slice(0, 90);
      await recordAdminSend(sql, { key, delivered: false, messageId: null, error: code, ms });
      if (messageRowId) await finishReplyDelivery(sql, { messageRowId, delivered: false, error: code });
      console.error("factory_admin_send", { owner, key, delivered: false, ms, code, detail });
      res.statusCode = 502;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ delivered: false, duplicate: false, error: code, detail, ms }));
    }
  } catch (error) {
    console.error("factory_admin_send_failed", { owner, errorType: error instanceof Error ? error.name : "unknown" });
    res.statusCode = 500; res.end(JSON.stringify({ error: "temporary_failure" }));
  }
}
