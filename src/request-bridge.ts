// The reply bridge: the agent's words reach the customer, and the customer's
// answer comes back to the same request.
//
// The understanding is the agent's. This module carries it: it recognises a
// reply the agent wrote on the issue, delivers it once through the customer's
// own managed bot, and takes the customer's answer back to the same issue. It
// never writes a reply of its own, and it never treats unmarked text as an
// agent instruction.
//
// Exactly-once in both directions, by source key:
//   agent -> customer: one row per GitHub comment  (`gh:<comment id>`)
//   customer -> agent: one row per Telegram message (`tg:<message id>`)
// A retried webhook, a repeated poll or a lost response all land on the same
// row, so nothing is delivered twice.

import { randomUUID } from "node:crypto";
import { escapeHtml } from "./html.js";
import { sanitizeRequestText } from "./intake-gate.js";
import { ownerStage, stageMarker } from "./owner-stage.js";
import { sendMessage } from "./telegram.js";

type Query = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;
type Fetcher = typeof fetch;

export const AGENT_REPLY_MARKER = "xelvor-agent-reply";
export const USER_MESSAGE_MARKER = "xelvor-user-message";
export const MAX_REPLY_TEXT = 2000;
export const MAX_POLLED_REQUESTS = 25;
// One drain must not make ten customers queue behind each other. Everything that
// talks to GitHub or Telegram runs a few at a time instead of one after another.
export const BRIDGE_CONCURRENCY = 6;

async function mapWithConcurrency<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const width = Math.max(1, Math.min(limit, items.length));
  let next = 0;
  const workers = Array.from({ length: width }, async () => {
    while (next < items.length) {
      const index = next++;
      await fn(items[index]);
    }
  });
  await Promise.all(workers);
}
export const MAX_ATTEMPTS = 5;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGENT_REPLY_LINE = /^<!--\s*xelvor-agent-reply:([0-9a-fA-F-]{36})\s*-->[ \t]*\r?\n?/;

export function agentReplyMarker(requestId: string): string {
  return `<!-- ${AGENT_REPLY_MARKER}:${requestId} -->`;
}

export function userMessageMarker(requestId: string, sourceKey: string): string {
  const digest = sourceKey.replace(/[^A-Za-z0-9:._-]/g, "").slice(0, 80);
  return `<!-- ${USER_MESSAGE_MARKER}:${requestId}:${digest} -->`;
}

// A reply counts only when the marker is the first thing in the comment and
// names a real request id. Anything else on the issue is a note, never a
// message to a customer.
export function parseAgentReply(body: unknown): { requestId: string; text: string } | null {
  if (typeof body !== "string") return null;
  const match = body.replace(/^\s+/, "").match(AGENT_REPLY_LINE);
  if (!match) return null;
  const requestId = match[1].toLowerCase();
  if (!UUID_PATTERN.test(requestId)) return null;
  const text = sanitizeRequestText(body.replace(/^\s+/, "").slice(match[0].length)).text;
  if (!text) return null;
  return { requestId, text: text.slice(0, MAX_REPLY_TEXT) };
}

export function parseUserMessage(body: unknown): { requestId: string; sourceKey: string } | null {
  if (typeof body !== "string") return null;
  const match = body.match(new RegExp(`<!--\\s*${USER_MESSAGE_MARKER}:([0-9a-fA-F-]{36}):([A-Za-z0-9:._-]{1,80})\\s*-->`));
  if (!match) return null;
  const requestId = match[1].toLowerCase();
  if (!UUID_PATTERN.test(requestId)) return null;
  return { requestId, sourceKey: match[2] };
}

// Customer text is quoted into the issue exactly as it arrived, and never as
// markdown that could ping someone or swallow the rest of the comment.
export function quoteCustomerText(value: string): string {
  return value
    .replace(/```/g, "``\u200b`")
    .split("\n")
    .map((line) => `> ${line.replace(/@/g, "@\u200b")}`)
    .join("\n");
}

export async function ensureRequestBridgeSchema(db: Query): Promise<void> {
  await db`ALTER TABLE factory_edit_requests ADD COLUMN IF NOT EXISTS owner_chat_id BIGINT`;
  await db`ALTER TABLE factory_edit_requests ADD COLUMN IF NOT EXISTS reply_cursor_at TIMESTAMPTZ`;
  // The ETag of the last comment page we read. A drain that asks again with it
  // gets a 304, which GitHub does not count against the rate limit, so a drain
  // every thirty seconds costs almost nothing while nothing is happening.
  await db`ALTER TABLE factory_edit_requests ADD COLUMN IF NOT EXISTS comments_etag TEXT`;
  await db`
    CREATE TABLE IF NOT EXISTS factory_request_messages (
      id BIGSERIAL PRIMARY KEY,
      request_id UUID NOT NULL REFERENCES factory_edit_requests(id) ON DELETE CASCADE,
      direction TEXT NOT NULL CHECK (direction IN ('agent','user')),
      source_key TEXT NOT NULL UNIQUE,
      issue_comment_id BIGINT,
      body_text TEXT NOT NULL,
      delivery_status TEXT NOT NULL CHECK (delivery_status IN ('pending','sending','sent','failed','skipped')),
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ
    )
  `;
  await db`CREATE INDEX IF NOT EXISTS factory_request_messages_request_idx ON factory_request_messages(request_id, created_at)`;
  // An existing database was created before 'sending' existed, and a claimed
  // row needs it. Widening the check is idempotent and safe to run every time.
  // Two drains can run this at once, so losing the race to add the constraint
  // is not an error: the constraint exists either way, which is the point.
  try {
    await db`ALTER TABLE factory_request_messages DROP CONSTRAINT IF EXISTS factory_request_messages_delivery_status_check`;
    await db`ALTER TABLE factory_request_messages ADD CONSTRAINT factory_request_messages_delivery_status_check CHECK (delivery_status IN ('pending','sending','sent','failed','skipped'))`;
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code !== "42710") throw error;
  }
  await db`CREATE INDEX IF NOT EXISTS factory_request_messages_status_idx ON factory_request_messages(direction, delivery_status)`;
}

type BridgeConfig = { repo: string; token: string };

// The comment page for one issue, with the ETag of the last read. A 304 means
// nothing new is there, and GitHub does not charge a 304 against the rate
// limit, which is what makes a frequent drain affordable.
async function githubComments(
  config: BridgeConfig,
  issueNumber: number,
  query: string,
  etag: string,
  fetcher: Fetcher,
): Promise<{ notModified: boolean; etag: string; comments: any[] }> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${config.token}`,
    "x-github-api-version": "2022-11-28",
  };
  if (etag) headers["if-none-match"] = etag;
  const response = await fetcher(`https://api.github.com/repos/${config.repo}/issues/${issueNumber}/comments?${query}`, {
    headers,
    signal: AbortSignal.timeout(4_000),
  });
  if (response.status === 304) return { notModified: true, etag, comments: [] };
  if (!response.ok) throw new Error(`request_bridge_http_${response.status}`);
  const raw = await response.text();
  const data = raw ? JSON.parse(raw) : null;
  return { notModified: false, etag: response.headers.get("etag") ?? "", comments: Array.isArray(data) ? data : [] };
}

async function githubCall(config: BridgeConfig, path: string, init: RequestInit = {}, fetcher: Fetcher = fetch): Promise<any> {
  const response = await fetcher(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${config.token}`,
      "x-github-api-version": "2022-11-28",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    signal: AbortSignal.timeout(4_000),
  });
  if (!response.ok) throw new Error(`request_bridge_http_${response.status}`);
  const raw = await response.text();
  return raw ? JSON.parse(raw) : null;
}

// One row per agent comment, whatever happens next. The unique source key is
// what makes a repeated poll harmless.
export async function recordAgentReply(
  db: Query,
  input: { requestId: string; commentId: number; text: string },
): Promise<boolean> {
  if (!UUID_PATTERN.test(input.requestId) || !Number.isSafeInteger(input.commentId) || input.commentId <= 0) return false;
  const rows = await db`
    INSERT INTO factory_request_messages(request_id, direction, source_key, issue_comment_id, body_text, delivery_status)
    VALUES (${input.requestId}::uuid, 'agent', ${`gh:${input.commentId}`}, ${input.commentId}, ${input.text}, 'pending')
    ON CONFLICT (source_key) DO NOTHING
    RETURNING id
  `;
  return rows.length > 0;
}

async function deliverPending(db: Query, limit = 50): Promise<{ delivered: number; failed: number }> {
  // The reply goes out from the FACTORY bot, in the customer's own private
  // chat with it: that is the conversation they started the request in, and
  // the only chat the factory is certain about. The managed bot is not used
  // for this at all.
  //
  // Each row is claimed before it is sent. Two drains can overlap now that a
  // comment, the schedule and an agent can all ask for one, and the claim is
  // what stops the same reply going out twice. A row left in 'sending' by a
  // crashed run is reclaimable after five minutes, so nothing is stuck forever.
  const claimed = await db`
    UPDATE factory_request_messages m
    SET delivery_status='sending', attempts=m.attempts+1, updated_at=NOW()
    WHERE m.id IN (
      SELECT m2.id
      FROM factory_request_messages m2
      WHERE m2.direction='agent'
        AND m2.attempts < ${MAX_ATTEMPTS}
        AND (
          m2.delivery_status='pending'
          OR (m2.delivery_status='sending' AND m2.updated_at < NOW() - INTERVAL '5 minutes')
        )
      ORDER BY m2.created_at ASC
      LIMIT ${limit}
    )
    RETURNING m.id, m.body_text, m.attempts,
      (SELECT r.owner_telegram_id FROM factory_edit_requests r WHERE r.id=m.request_id) AS owner_telegram_id
  `;
  let delivered = 0;
  let failed = 0;
  const factoryBotToken = (process.env.FACTORY_BOT_TOKEN ?? "").trim();
  await mapWithConcurrency(claimed, BRIDGE_CONCURRENCY, async (row: any) => {
    const messageId = Number(row.id);
    const attempts = Number(row.attempts);
    // The owner id IS the private chat id with the factory bot, recorded when
    // the request was created. Nothing is guessed and nothing is decrypted.
    const chatId = Number(row.owner_telegram_id);
    if (!Number.isSafeInteger(chatId) || chatId <= 0) {
      await db`UPDATE factory_request_messages SET delivery_status='skipped', last_error='no_owner_chat', updated_at=NOW() WHERE id=${messageId}`;
      console.warn("factory_request_reply_skipped", { messageId, reason: "no_owner_chat" });
      return;
    }
    if (!factoryBotToken) {
      await db`UPDATE factory_request_messages SET delivery_status='failed', last_error='factory_bot_token_missing', updated_at=NOW() WHERE id=${messageId}`;
      console.error("factory_request_reply_delivery_failed", { messageId, attempts, code: "factory_bot_token_missing" });
      failed++;
      return;
    }
    try {
      await sendMessage(factoryBotToken, chatId, escapeHtml(String(row.body_text)));
      await db`UPDATE factory_request_messages SET delivery_status='sent', sent_at=NOW(), last_error=NULL, updated_at=NOW() WHERE id=${messageId}`;
      delivered++;
    } catch (error) {
      // The reason has to be in the log, or a failed delivery is a mystery.
      // Telegram's own description ("chat not found", "bot was blocked") is not
      // a secret; a decryption failure is reported as exactly that.
      const raw = error instanceof Error ? error.message : String(error);
      const telegram = raw.match(/^telegram_([a-zA-Z]+)_failed_(\d+)(?::(.*))?$/);
      const code = telegram
        ? `telegram_${telegram[1]}_failed_${telegram[2]}`
        : (raw.startsWith("invalid_encrypted_token") || /unable to authenticate|bad decrypt/i.test(raw)
            ? "token_decrypt_failed"
            : raw.startsWith("token_encryption_key_not_configured") ? "encryption_key_missing" : "send_failed");
      const detail = (telegram?.[3] ?? raw).replace(/[\u0000-\u001f]/g, " ").slice(0, 90);
      // A wrong token, a blocked bot or a chat that does not exist will never
      // start working by itself: stop at once instead of retrying a dead send.
      const permanent = code === "token_decrypt_failed" || code === "encryption_key_missing"
        || code === "telegram_sendMessage_failed_400" || code === "telegram_sendMessage_failed_403";
      const status = permanent || attempts >= MAX_ATTEMPTS ? "failed" : "pending";
      await db`UPDATE factory_request_messages SET delivery_status=${status}, last_error=${code}, updated_at=NOW() WHERE id=${messageId}`;
      // Without the cause, "fetch failed" names nothing: it can be DNS, a
      // refused connection, a route that does not exist or a reset. The cause
      // code (ENETUNREACH, ECONNRESET, ETIMEDOUT) is what makes the next one
      // diagnosable, and it is not a secret.
      const cause = (error as { cause?: unknown })?.cause as { code?: string; name?: string; message?: string } | undefined;
      const causeText = cause
        ? `${cause.code ?? cause.name ?? "cause"}:${String(cause.message ?? "").replace(/[\u0000-\u001f]/g, " ").slice(0, 60)}`
        : "";
      console.error("factory_request_reply_delivery_failed", { messageId, attempts, code, detail, cause: causeText, errorType: error instanceof Error ? error.name : "unknown" });
      failed++;
    }
  });
  return { delivered, failed };
}

// Reads the issue comments of every open request, records any agent reply once
// and delivers it. Bounded: a handful of issues per pass, one page each.
export async function processRequestBridge(
  db: Query,
  config: BridgeConfig | null,
  fetcher: Fetcher = fetch,
): Promise<{ polled: number; recorded: number; delivered: number; failed: number }> {
  if (!config) return { polled: 0, recorded: 0, delivered: 0, failed: 0 };
  await ensureRequestBridgeSchema(db);
  const open = await db`
    SELECT r.id AS request_id, r.reply_cursor_at, r.comments_etag, r.created_at, o.issue_number
    FROM factory_edit_requests r
    JOIN factory_github_edit_outbox o ON o.request_id=r.id AND o.issue_number IS NOT NULL
    WHERE r.status IN ('pending','in_progress')
    ORDER BY o.updated_at DESC
    LIMIT ${MAX_POLLED_REQUESTS}
  `;
  let recorded = 0;
  await mapWithConcurrency(open, BRIDGE_CONCURRENCY, async (row: any) => {
    const issueNumber = Number(row.issue_number);
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) return;
    const since = row.reply_cursor_at ? new Date(String(row.reply_cursor_at)).toISOString() : new Date(String(row.created_at)).toISOString();
    const params = new URLSearchParams({ since, per_page: "30", sort: "created", direction: "asc" });
    let comments: any[] = [];
    let etag = String(row.comments_etag ?? "");
    try {
      const page = await githubComments(config, issueNumber, params.toString(), etag, fetcher);
      // Nothing new since the last read: no work, and no rate-limit cost.
      if (page.notModified) return;
      comments = page.comments;
      etag = page.etag;
    } catch (error) {
      console.error("factory_request_bridge_poll_failed", { issueNumber, errorType: error instanceof Error ? error.name : "unknown" });
      return;
    }
    let newest = "";
    for (const comment of comments) {
      const createdAt = String(comment?.created_at ?? "");
      if (createdAt && (!newest || createdAt > newest)) newest = createdAt;
      const parsed = parseAgentReply(comment?.body);
      if (!parsed || parsed.requestId !== String(row.request_id)) continue;
      if (await recordAgentReply(db, { requestId: parsed.requestId, commentId: Number(comment.id), text: parsed.text })) recorded++;
    }
    if (newest) {
      await db`UPDATE factory_edit_requests SET reply_cursor_at=${newest}::timestamptz, comments_etag=${etag || null}, updated_at=NOW() WHERE id=${String(row.request_id)}::uuid`;
    } else if (etag && etag !== String(row.comments_etag ?? "")) {
      await db`UPDATE factory_edit_requests SET comments_etag=${etag}, updated_at=NOW() WHERE id=${String(row.request_id)}::uuid`;
    }
  });
  const delivery = await deliverPending(db);
  return { polled: open.length, recorded, delivered: delivery.delivered, failed: delivery.failed };
}

export async function processRequestBridgeSafely(
  db: Query,
  fetcher: Fetcher = fetch,
): Promise<{ polled: number; recorded: number; delivered: number; failed: number }> {
  const empty = { polled: 0, recorded: 0, delivered: 0, failed: 0 };
  try {
    const { githubEditConfigFromEnv } = await import("./github-edit-intake.js");
    const config = githubEditConfigFromEnv();
    if (!config) return empty;
    const result = await processRequestBridge(db, { repo: config.repo, token: config.token }, fetcher);
    if (result.recorded || result.delivered || result.failed) {
      console.warn("factory_request_bridge_processed", result);
    }
    // Returned so the caller can report the counts. A drain that says what it
    // did is measurable; one that answers only "ok" is not.
    return result;
  } catch (error) {
    console.error("factory_request_bridge_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    return empty;
  }
}

// The reverse path: a customer's answer, forwarded by their own bot, becomes a
// comment on the same request. Only the open request of that one instance is
// ever addressed, and the same Telegram message can never post twice.
// One owner, one active conversation. A thread belongs to the person, not to
// the copy: both entry points (the factory bot's chat, and a copy's own bot
// forwarding to /api/request-reply) resolve it here, so one person's messages
// can never split across two requests. The instance stays a property of the
// request, so anything that touches a specific copy still knows which one.
export async function activeOwnerThread(
  db: Query,
  ownerTelegramId: number,
): Promise<{ requestId: string; issueNumber: number; instanceId: string } | null> {
  const ownerId = Number(ownerTelegramId);
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return null;
  const rows = await db`
    SELECT r.id AS request_id, o.issue_number, r.instance_id
    FROM factory_edit_requests r
    JOIN factory_github_edit_outbox o ON o.request_id=r.id AND o.issue_number IS NOT NULL
    WHERE r.owner_telegram_id=${ownerId} AND r.status IN ('pending','in_progress')
    ORDER BY r.created_at DESC
    LIMIT 1
  `;
  if (!rows.length) return null;
  return {
    requestId: String(rows[0].request_id),
    issueNumber: Number(rows[0].issue_number),
    instanceId: String(rows[0].instance_id),
  };
}

// Which owner a copy belongs to. A copy's own bot only knows its instance.
export async function ownerOfInstance(db: Query, instanceId: string): Promise<number | null> {
  if (!UUID_PATTERN.test(String(instanceId))) return null;
  const rows = await db`SELECT owner_telegram_id FROM factory_instances WHERE id=${String(instanceId)}::uuid LIMIT 1`;
  if (!rows.length) return null;
  const ownerId = Number(rows[0].owner_telegram_id);
  return Number.isSafeInteger(ownerId) && ownerId > 0 ? ownerId : null;
}

export async function appendUserMessage(
  db: Query,
  config: BridgeConfig | null,
  input: { instanceId?: string; provisioningRequestId?: string; text: string; sourceMessageId: string },
  fetcher: Fetcher = fetch,
): Promise<{ appended: boolean; reason?: string }> {
  if (!config) return { appended: false, reason: "bridge_disabled" };
  // A managed bot knows the provisioning request id it was created with, not
  // the factory's instance id, so both are accepted and both resolve to
  // exactly one instance.
  let instanceId = String(input.instanceId ?? "");
  if (!UUID_PATTERN.test(instanceId) && input.provisioningRequestId) {
    const { resolveInstanceByRequestId } = await import("./instance-switches.js");
    instanceId = (await resolveInstanceByRequestId(db, String(input.provisioningRequestId))) ?? "";
  }
  if (!UUID_PATTERN.test(instanceId)) return { appended: false, reason: "invalid_instance" };
  const clean = sanitizeRequestText(input.text).text.slice(0, MAX_REPLY_TEXT);
  if (!clean) return { appended: false, reason: "empty" };
  // Resolve the owner's single active thread, not the copy's own request: a
  // person talking through one copy still continues the one conversation they
  // have open, and their text can never land on someone else's request.
  const ownerId = await ownerOfInstance(db, instanceId);
  if (!ownerId) return { appended: false, reason: "unknown_owner" };
  const thread = await activeOwnerThread(db, ownerId);
  if (!thread) return { appended: false, reason: "no_open_request" };
  const requestId = thread.requestId;
  const issueNumber = thread.issueNumber;
  const sourceKey = `tg:${String(input.sourceMessageId).slice(0, 60)}`;
  const inserted = await db`
    INSERT INTO factory_request_messages(request_id, direction, source_key, body_text, delivery_status)
    VALUES (${requestId}::uuid, 'user', ${sourceKey}, ${clean}, 'pending')
    ON CONFLICT (source_key) DO NOTHING
    RETURNING id
  `;
  if (!inserted.length) return { appended: false, reason: "duplicate" };
  const messageRowId = Number(inserted[0].id);
  // Where the owner is in the flow, so the reply fits their step: an owner
  // picking a template is not asking for an edit.
  const stage = stageMarker(await ownerStage(db, ownerId));
  const body = [userMessageMarker(requestId, sourceKey), stage, "", quoteCustomerText(clean), ""]
    .filter((part, index) => index !== 1 || part)
    .join("\n");
  try {
    const comment = await githubCall(config, `/repos/${config.repo}/issues/${issueNumber}/comments`, {
      method: "POST",
      body: JSON.stringify({ body }),
    }, fetcher);
    await db`UPDATE factory_request_messages SET delivery_status='sent', issue_comment_id=${Number(comment?.id) || null}, sent_at=NOW(), updated_at=NOW() WHERE id=${messageRowId}`;
    return { appended: true };
  } catch (error) {
    console.error("factory_request_user_message_post_failed", { requestId, errorType: error instanceof Error ? error.name : "unknown" });
    await db`UPDATE factory_request_messages SET delivery_status='failed', last_error='issue_comment_failed', updated_at=NOW() WHERE id=${messageRowId}`;
    return { appended: false, reason: "issue_comment_failed" };
  }
}

// The reverse path for the factory-bot loop: the customer answers in their own
// chat with the FACTORY bot, so the factory's own webhook hands that text to
// the request it belongs to. Only an open request of that same owner is ever
// addressed, and the same Telegram message can never post twice.
export async function appendOwnerAnswer(
  db: Query,
  config: BridgeConfig | null,
  input: { ownerTelegramId: number; text: string; sourceMessageId: string },
  fetcher: Fetcher = fetch,
): Promise<{ appended: boolean; reason?: string }> {
  if (!config) return { appended: false, reason: "bridge_disabled" };
  const ownerId = Number(input.ownerTelegramId);
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return { appended: false, reason: "invalid_owner" };
  const clean = sanitizeRequestText(input.text).text.slice(0, MAX_REPLY_TEXT);
  if (!clean) return { appended: false, reason: "empty" };
  const rows = await db`
    SELECT r.id AS request_id, r.instance_id, o.issue_number
    FROM factory_edit_requests r
    LEFT JOIN factory_github_edit_outbox o ON o.request_id=r.id
    WHERE r.owner_telegram_id=${ownerId} AND r.status IN ('pending','in_progress')
    ORDER BY r.created_at DESC
    LIMIT 1
  `;
  if (!rows.length) return { appended: false, reason: "no_open_request" };
  // The thread exists but its issue has not been created yet: the first message
  // opens the request, and the next one can arrive before the drain has made the
  // issue. Folding it into the request text keeps the customer's words instead
  // of dropping them; the agent reads them in the issue body.
  if (rows[0].issue_number === null || rows[0].issue_number === undefined) {
    const folded = await db`
      UPDATE factory_edit_requests
      SET request_text = left(request_text || ${"\n\n"} || ${clean}, 4000), updated_at=NOW()
      WHERE id=${String(rows[0].request_id)}::uuid
      RETURNING id
    `;
    if (!folded.length) return { appended: false, reason: "no_open_request" };
    console.info("factory_request_answer_folded_before_issue", { requestId: String(rows[0].request_id) });
    return { appended: true };
  }
  const requestId = String(rows[0].request_id);
  const issueNumber = Number(rows[0].issue_number);
  const sourceKey = `tg:${String(input.sourceMessageId).slice(0, 60)}`;
  const inserted = await db`
    INSERT INTO factory_request_messages(request_id, direction, source_key, body_text, delivery_status)
    VALUES (${requestId}::uuid, 'user', ${sourceKey}, ${clean}, 'pending')
    ON CONFLICT (source_key) DO NOTHING
    RETURNING id
  `;
  if (!inserted.length) return { appended: false, reason: "duplicate" };
  const messageRowId = Number(inserted[0].id);
  // The step the owner is in, so the reply fits it: someone picking a template
  // is not describing an edit.
  const stage = stageMarker(await ownerStage(db, ownerId));
  const body = [userMessageMarker(requestId, sourceKey), stage, "", quoteCustomerText(clean), ""]
    .filter((part, index) => index !== 1 || part)
    .join("\n");
  try {
    const comment = await githubCall(config, `/repos/${config.repo}/issues/${issueNumber}/comments`, {
      method: "POST",
      body: JSON.stringify({ body }),
    }, fetcher);
    await db`UPDATE factory_request_messages SET delivery_status='sent', issue_comment_id=${Number(comment?.id) || null}, sent_at=NOW(), updated_at=NOW() WHERE id=${messageRowId}`;
    return { appended: true };
  } catch (error) {
    console.error("factory_request_user_message_post_failed", { requestId, errorType: error instanceof Error ? error.name : "unknown" });
    await db`UPDATE factory_request_messages SET delivery_status='failed', last_error='issue_comment_failed', updated_at=NOW() WHERE id=${messageRowId}`;
    return { appended: false, reason: "issue_comment_failed" };
  }
}

// Called from the factory webhook for a plain private message: if that chat has
// an open request whose instance has the reply switch on, the text belongs on
// the request. Returns false when the message is ordinary bot traffic, so the
// existing flow continues untouched.
export async function appendOwnerAnswerSafely(
  db: Query,
  input: { ownerTelegramId: number; text: string; sourceMessageId: string; switchOn: (instanceId: string) => Promise<boolean> },
  fetcher: Fetcher = fetch,
): Promise<boolean> {
  try {
    const { githubEditConfigFromEnv } = await import("./github-edit-intake.js");
    const config = githubEditConfigFromEnv();
    if (!config) return false;
    const rows = await db`
      SELECT r.instance_id
      FROM factory_edit_requests r
      WHERE r.owner_telegram_id=${Number(input.ownerTelegramId)} AND r.status IN ('pending','in_progress')
      ORDER BY r.created_at DESC
      LIMIT 1
    `;
    if (!rows.length) return false;
    if (!(await input.switchOn(String(rows[0].instance_id)))) return false;
    const result = await appendOwnerAnswer(db, { repo: config.repo, token: config.token }, input, fetcher);
    return result.appended;
  } catch (error) {
    console.error("factory_request_owner_answer_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

// The factory bot is a conversation, not a form: a message from an owner with
// no open request opens one on their most recent active copy, so the agent has
// somewhere to answer and the customer is never told to wait for a balance.
// The instance, the public code and the template come from the factory record;
// nothing in the text chooses them.
export async function openRequestFromMessage(
  db: Query,
  input: { ownerTelegramId: number; text: string },
): Promise<{ requestId: string } | null> {
  const ownerId = Number(input.ownerTelegramId);
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return null;
  const clean = sanitizeRequestText(input.text).text.slice(0, MAX_REPLY_TEXT);
  if (!clean) return null;
  const open = await db`
    SELECT 1 FROM factory_edit_requests
    WHERE owner_telegram_id=${ownerId} AND status IN ('pending','in_progress') LIMIT 1
  `;
  if (open.length) return null;
  const instances = await db`
    SELECT id, public_code, template_key
    FROM factory_instances
    WHERE owner_telegram_id=${ownerId} AND status='active'
    ORDER BY updated_at DESC
    LIMIT 1
  `;
  if (!instances.length) return null;
  const instance = instances[0];
  const requestId = randomUUID();
  try {
    await db`
      INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source)
      VALUES (${requestId}::uuid, ${String(instance.id)}::uuid, ${ownerId}, ${String(instance.public_code)}, ${clean}, 'pending', 'free')
    `;
  } catch (error) {
    console.error("factory_request_open_from_message_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    return null;
  }
  console.info("factory_request_opened_from_message", { requestId, ownerId });
  return { requestId };
}

// One entry point for the factory bot's private text messages: continue the
// owner's open request, or open one. Returns true when the message was taken as
// conversation, false when it is ordinary bot traffic and the caller continues.
// The create-bot hint is the last resort. It never fires on a message the
// conversation already took, and never for an owner who already has a copy:
// one inbound message gets one reply, and no flow the owner did not start
// swallows their text.
export function shouldPromptCreateBot(state: { tookIt: boolean; ownsInstance: boolean }): boolean {
  if (state.tookIt) return false;
  return !state.ownsInstance;
}

export async function handleOwnerConversation(
  db: Query,
  input: { ownerTelegramId: number; text: string; sourceMessageId: string; instanceSwitchOff?: (instanceId: string) => Promise<boolean> },
  fetcher: Fetcher = fetch,
): Promise<boolean> {
  try {
    const { githubEditConfigFromEnv } = await import("./github-edit-intake.js");
    const config = githubEditConfigFromEnv();
    const open = await db`
      SELECT r.id AS request_id, r.instance_id
      FROM factory_edit_requests r
      WHERE r.owner_telegram_id=${Number(input.ownerTelegramId)} AND r.status IN ('pending','in_progress')
      ORDER BY r.created_at DESC LIMIT 1
    `;
    if (!open.length) {
      const created = await openRequestFromMessage(db, input);
      return Boolean(created);
    }
    if (!config) return false;
    if (input.instanceSwitchOff && await input.instanceSwitchOff(String(open[0].instance_id))) return false;
    const result = await appendOwnerAnswer(db, { repo: config.repo, token: config.token }, input, fetcher);
    return result.appended;
  } catch (error) {
    console.error("factory_request_owner_conversation_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}
