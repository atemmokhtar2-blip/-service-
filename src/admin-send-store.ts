// Idempotency for the direct delivery path. One row per key: the first caller
// claims it, sends, and records the outcome; every later caller with the same
// key gets that recorded outcome instead of a second message.

type Query = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;

export type AdminSendRow = {
  idempotency_key: string;
  owner_telegram_id: string | number;
  delivered: boolean;
  telegram_message_id: string | number | null;
  error: string | null;
  duration_ms: number | null;
};

export async function ensureAdminSendSchema(db: Query): Promise<void> {
  await db`
    CREATE TABLE IF NOT EXISTS factory_admin_sends (
      idempotency_key TEXT PRIMARY KEY,
      owner_telegram_id BIGINT NOT NULL,
      delivered BOOLEAN NOT NULL DEFAULT FALSE,
      telegram_message_id BIGINT,
      error TEXT,
      duration_ms INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

// True only for the caller that actually created the row. The insert is the
// lock: two callers racing the same key cannot both get true.
export async function claimAdminSend(db: Query, input: { key: string; owner: number }): Promise<boolean> {
  const rows = await db`
    INSERT INTO factory_admin_sends(idempotency_key, owner_telegram_id)
    VALUES (${input.key}, ${input.owner})
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING idempotency_key
  `;
  return rows.length > 0;
}

export async function recordAdminSend(
  db: Query,
  input: { key: string; delivered: boolean; messageId: number | null; error: string | null; ms: number },
): Promise<void> {
  await db`
    UPDATE factory_admin_sends
    SET delivered=${input.delivered}, telegram_message_id=${input.messageId}, error=${input.error}, duration_ms=${input.ms}, updated_at=NOW()
    WHERE idempotency_key=${input.key}
  `;
}

export async function readAdminSend(db: Query, key: string): Promise<AdminSendRow | null> {
  const rows = await db`
    SELECT idempotency_key, owner_telegram_id, delivered, telegram_message_id, error, duration_ms
    FROM factory_admin_sends WHERE idempotency_key=${key} LIMIT 1
  `;
  return rows.length ? rows[0] as AdminSendRow : null;
}

// The reply the agent is sending is the same reply the drain would deliver from
// the GitHub comment, so both share one row in factory_request_messages, keyed
// by the comment id. This claims that row for the direct path: created as
// 'sending' if it does not exist, or taken over from 'pending' or 'failed'.
// Anything already 'sent' or 'sending' belongs to another attempt and is never
// sent again.
export type ReplyClaim =
  | { owned: true; messageRowId: number }
  | { owned: false; state: "sent" | "sending" | "skipped" | "missing" };

export async function claimReplyDelivery(
  db: Query,
  input: { requestId: string; sourceKey: string; text: string; commentId: number | null },
): Promise<ReplyClaim> {
  const inserted = await db`
    INSERT INTO factory_request_messages(request_id, direction, source_key, issue_comment_id, body_text, delivery_status, attempts)
    VALUES (${input.requestId}::uuid, 'agent', ${input.sourceKey}, ${input.commentId}, ${input.text}, 'sending', 1)
    ON CONFLICT (source_key) DO NOTHING
    RETURNING id
  `;
  if (inserted.length) return { owned: true, messageRowId: Number(inserted[0].id) };
  const taken = await db`
    UPDATE factory_request_messages
    SET delivery_status='sending', attempts=attempts+1, updated_at=NOW()
    WHERE source_key=${input.sourceKey} AND delivery_status IN ('pending','failed')
    RETURNING id
  `;
  if (taken.length) return { owned: true, messageRowId: Number(taken[0].id) };
  const current = await db`
    SELECT delivery_status FROM factory_request_messages WHERE source_key=${input.sourceKey} LIMIT 1
  `;
  if (!current.length) return { owned: false, state: "missing" };
  const state = String(current[0].delivery_status);
  if (state === "sent") return { owned: false, state: "sent" };
  if (state === "sending") return { owned: false, state: "sending" };
  return { owned: false, state: "skipped" };
}

export async function finishReplyDelivery(
  db: Query,
  input: { messageRowId: number; delivered: boolean; error: string | null },
): Promise<void> {
  if (input.delivered) {
    await db`UPDATE factory_request_messages SET delivery_status='sent', sent_at=NOW(), last_error=NULL, updated_at=NOW() WHERE id=${input.messageRowId}`;
  } else {
    await db`UPDATE factory_request_messages SET delivery_status='failed', last_error=${input.error}, updated_at=NOW() WHERE id=${input.messageRowId}`;
  }
}
