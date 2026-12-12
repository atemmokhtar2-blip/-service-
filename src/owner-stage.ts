// Where each owner is in the factory flow, read from the factory database.
//
// The stage travels with the owner's message so the reply fits the step the
// owner is actually in: someone picking a template is not describing an edit,
// and someone waiting for provisioning is not starting a new bot. The stage is
// context for the reader, never an instruction: it says where the owner is, not
// what to do about it.

type Query = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;

export type OwnerStage =
  | "choose"            // nothing started: new bot or an edit on an existing one
  | "pick_template"     // choosing which template to build
  | "awaiting_token"    // waiting for their BotFather token
  | "describe_edit"     // a draft is open and the description has not arrived
  | "confirm_edit"      // description written, waiting for their confirmation
  | "request_open"      // their request is open on the issue thread
  | "provisioning"      // their copy is being built
  | "done";             // their copy exists and answers

// Best effort by design: a stage that cannot be read is reported as unknown
// rather than failing the message it travels with.
export async function ownerStage(db: Query, ownerTelegramId: number): Promise<OwnerStage | null> {
  const ownerId = Number(ownerTelegramId);
  if (!Number.isSafeInteger(ownerId) || ownerId <= 0) return null;
  try {
    const pendingToken = await db`
      SELECT 1 FROM factory_pending_actions
      WHERE telegram_user_id=${ownerId} AND action='awaiting_token' LIMIT 1
    `;
    if (pendingToken.length) return "awaiting_token";

    const draft = await db`
      SELECT request_text FROM factory_edit_drafts
      WHERE telegram_user_id=${ownerId} LIMIT 1
    `;
    if (draft.length) return draft[0].request_text ? "confirm_edit" : "describe_edit";

    const openRequest = await db`
      SELECT 1 FROM factory_edit_requests
      WHERE owner_telegram_id=${ownerId} AND status IN ('pending','in_progress') LIMIT 1
    `;
    if (openRequest.length) return "request_open";

    const instances = await db`
      SELECT status FROM factory_instances
      WHERE owner_telegram_id=${ownerId}
      ORDER BY updated_at DESC LIMIT 1
    `;
    if (!instances.length) return "choose";
    const status = String(instances[0].status ?? "");
    if (status === "provisioning") return "provisioning";
    if (status === "active") return "done";
    return "pick_template";
  } catch (error) {
    console.error("factory_owner_stage_read_failed", { ownerId, errorType: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}

// The stage rides on the owner's message as an HTML comment, the same way the
// message markers do, so it never shows in the rendered thread.
export function stageMarker(stage: OwnerStage | null): string {
  return stage ? `<!-- xelvor-owner-stage:${stage} -->` : "";
}
