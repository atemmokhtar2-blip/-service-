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
