// Per-instance behavior switches.
//
// Every instance of a template runs the same deployed code, so a change asked
// for by one owner would otherwise change every owner's bot. A switch is the
// per-instance gate: the change ships in the shared code behind a switch key,
// and the switch is on only for the instance whose owner asked for it.
//
// The store lives here, in the factory database, because the factory already
// owns instance identity. No row means off, so an instance that has no
// switches behaves exactly as it did before this table existed.

type Query = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;

export const SWITCH_KEY_PATTERN = /^[a-z][a-z0-9_]{2,40}$/;
export const MAX_SWITCH_VALUE_LENGTH = 200;
export const MAX_SWITCHES_PER_INSTANCE = 25;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type InstanceSwitch = { key: string; value: string };

export async function ensureInstanceSwitchSchema(db: Query): Promise<void> {
  await db`
    CREATE TABLE IF NOT EXISTS factory_instance_switches (
      instance_id UUID NOT NULL REFERENCES factory_instances(id) ON DELETE CASCADE,
      switch_key TEXT NOT NULL,
      switch_value TEXT NOT NULL,
      source_request_id UUID REFERENCES factory_edit_requests(id) ON DELETE SET NULL,
      updated_by BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (instance_id, switch_key)
    )
  `;
}

export function isValidSwitchKey(key: unknown): key is string {
  return typeof key === "string" && SWITCH_KEY_PATTERN.test(key);
}

// A switch value is a short opaque string owned by the change that reads it.
// Control characters are refused so a value can never carry a second line into
// a Telegram message or an issue body.
export function normalizeSwitchValue(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_SWITCH_VALUE_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  return trimmed;
}

// The one reading rule for every consumer: anything that is not an explicit
// on value is off. A missing switch, an empty row and a typo all mean "behave
// as the code did before this switch existed".
export function switchIsOn(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "on" || normalized === "true" || normalized === "1" || normalized === "yes";
}

export async function instanceExists(db: Query, instanceId: string): Promise<boolean> {
  if (!UUID_PATTERN.test(instanceId)) return false;
  const rows = await db`SELECT 1 AS found FROM factory_instances WHERE id=${instanceId}::uuid LIMIT 1`;
  return rows.length > 0;
}

export async function listInstanceSwitches(db: Query, instanceId: string): Promise<Record<string, string>> {
  if (!UUID_PATTERN.test(instanceId)) return {};
  const rows = await db`
    SELECT switch_key, switch_value
    FROM factory_instance_switches
    WHERE instance_id=${instanceId}::uuid
    ORDER BY switch_key ASC
  `;
  const result: Record<string, string> = {};
  for (const row of rows) result[String(row.switch_key)] = String(row.switch_value);
  return result;
}

export async function getInstanceSwitch(db: Query, instanceId: string, key: string): Promise<string | null> {
  if (!UUID_PATTERN.test(instanceId) || !isValidSwitchKey(key)) return null;
  const rows = await db`
    SELECT switch_value FROM factory_instance_switches
    WHERE instance_id=${instanceId}::uuid AND switch_key=${key}
    LIMIT 1
  `;
  return rows.length ? String(rows[0].switch_value) : null;
}

export async function setInstanceSwitch(
  db: Query,
  input: { instanceId: string; key: string; value: string; updatedBy?: number | null; sourceRequestId?: string | null },
): Promise<InstanceSwitch | null> {
  const value = normalizeSwitchValue(input.value);
  if (!UUID_PATTERN.test(input.instanceId) || !isValidSwitchKey(input.key) || value === null) return null;
  const updatedBy = Number.isSafeInteger(Number(input.updatedBy)) && Number(input.updatedBy) > 0 ? Number(input.updatedBy) : null;
  const sourceRequestId = input.sourceRequestId && UUID_PATTERN.test(input.sourceRequestId) ? input.sourceRequestId : null;
  const rows = await db`
    INSERT INTO factory_instance_switches(instance_id, switch_key, switch_value, source_request_id, updated_by)
    SELECT ${input.instanceId}::uuid, ${input.key}, ${value}, ${sourceRequestId}::uuid, ${updatedBy}
    WHERE (SELECT count(*) FROM factory_instance_switches WHERE instance_id=${input.instanceId}::uuid) < ${MAX_SWITCHES_PER_INSTANCE}
    ON CONFLICT (instance_id, switch_key) DO UPDATE
      SET switch_value=EXCLUDED.switch_value,
        source_request_id=COALESCE(EXCLUDED.source_request_id, factory_instance_switches.source_request_id),
        updated_by=EXCLUDED.updated_by,
        updated_at=NOW()
    RETURNING switch_key, switch_value
  `;
  return rows.length ? { key: String(rows[0].switch_key), value: String(rows[0].switch_value) } : null;
}

export async function deleteInstanceSwitch(db: Query, instanceId: string, key: string): Promise<boolean> {
  if (!UUID_PATTERN.test(instanceId) || !isValidSwitchKey(key)) return false;
  const rows = await db`
    DELETE FROM factory_instance_switches
    WHERE instance_id=${instanceId}::uuid AND switch_key=${key}
    RETURNING switch_key
  `;
  return rows.length > 0;
}

// Resolves the public XV code an admin types to the instance it belongs to.
// The public code is an identifier for support and admin routing only; it is
// never accepted as authorization for a customer action.
export async function resolveInstanceByPublicCode(db: Query, publicCode: string): Promise<{ instanceId: string; templateKey: string } | null> {
  const code = String(publicCode ?? "").trim().toUpperCase();
  if (!/^[A-Z0-9-]{8,32}$/.test(code)) return null;
  const rows = await db`
    SELECT id, template_key FROM factory_instances WHERE public_code=${code} LIMIT 1
  `;
  if (!rows.length) return null;
  return { instanceId: String(rows[0].id), templateKey: String(rows[0].template_key) };
}

// Resolves the provisioning request id the origin service already stores to the
// instance that request created. Origin services receive the provisioning
// request id, not the factory's instance id, so this is the identifier they can
// present without a schema change on their side.
export async function resolveInstanceByRequestId(db: Query, requestId: string): Promise<string | null> {
  if (!UUID_PATTERN.test(requestId)) return null;
  const rows = await db`
    SELECT id FROM factory_instances WHERE request_id=${requestId}::uuid LIMIT 1
  `;
  return rows.length ? String(rows[0].id) : null;
}

export async function setSwitchForPublicCode(
  db: Query,
  input: { publicCode: string; key: string; value: string; updatedBy?: number | null },
): Promise<{ instanceId: string; templateKey: string; key: string; value: string } | null> {
  const target = await resolveInstanceByPublicCode(db, input.publicCode);
  if (!target) return null;
  const stored = await setInstanceSwitch(db, {
    instanceId: target.instanceId,
    key: input.key,
    value: input.value,
    updatedBy: input.updatedBy ?? null,
  });
  if (!stored) return null;
  return { ...target, key: stored.key, value: stored.value };
}
