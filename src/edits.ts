import { randomBytes, randomUUID } from "node:crypto";
import { sql } from "./db.js";
import { consumeEditCredit, getEditCreditStatus, transitionEditRequest } from "./edit-credit-store.js";
import { enqueueEditIntakeSafely } from "./edit-intake.js";
import { markIssueSync } from "./github-edit-intake.js";
import { DECISION_LABELS, ensureIntakeGateSchema, loadIntakeRead, markIntakeDelivery, runIntakeGateSafely, type IntakeGateResult } from "./intake-gate.js";
import { ensureRequestBridgeSchema } from "./request-bridge.js";
import { escapeHtml } from "./html.js";
import { buildManagedInstanceText } from "./instance-screen.js";
import {
  deleteInstanceSwitch,
  ensureInstanceSwitchSchema,
  isValidSwitchKey,
  listInstanceSwitches,
  resolveInstanceByPublicCode,
  setSwitchForPublicCode,
  switchIsOn,
} from "./instance-switches.js";
import { readTemplateVersion, snapshotRequestOrigin } from "./template-version.js";
import { editMessageText, sendMessage, type InlineButton, type TelegramUser } from "./telegram.js";

const token = () => process.env.FACTORY_BOT_TOKEN ?? "";

function formatTimeUntil(resetAt: unknown): string {
  const target = resetAt instanceof Date ? resetAt.getTime() : Date.parse(String(resetAt ?? ""));
  if (!Number.isFinite(target)) return "قريبًا";
  const totalMinutes = Math.max(1, Math.ceil((target - Date.now()) / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `${hours} ساعة و${minutes} دقيقة`;
  if (hours > 0) return `${hours} ساعة`;
  return `${minutes} دقيقة`;
}

export async function ensureEditSchema(): Promise<void> {
  await sql`ALTER TABLE factory_instances ADD COLUMN IF NOT EXISTS public_code TEXT`;
  await sql`ALTER TABLE factory_instances ADD COLUMN IF NOT EXISTS free_edit_credits INTEGER NOT NULL DEFAULT 1`;
  await sql`ALTER TABLE factory_instances ADD COLUMN IF NOT EXISTS free_edit_period DATE`;
  await sql`ALTER TABLE factory_instances ADD COLUMN IF NOT EXISTS paid_edit_credits INTEGER NOT NULL DEFAULT 0`;
  await sql`CREATE TABLE IF NOT EXISTS factory_user_edit_quotas (
    owner_telegram_id BIGINT PRIMARY KEY REFERENCES factory_users(telegram_user_id) ON DELETE CASCADE,
    free_credits INTEGER NOT NULL DEFAULT 2 CHECK (free_credits BETWEEN 0 AND 2),
    window_started_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  await sql`ALTER TABLE factory_user_edit_quotas ALTER COLUMN window_started_at DROP NOT NULL`;
  await sql`ALTER TABLE factory_user_edit_quotas ALTER COLUMN window_started_at DROP DEFAULT`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS factory_instances_public_code_unique ON factory_instances(public_code) WHERE public_code IS NOT NULL`;
  await sql`
    CREATE TABLE IF NOT EXISTS factory_edit_drafts (
      telegram_user_id BIGINT PRIMARY KEY REFERENCES factory_users(telegram_user_id) ON DELETE CASCADE,
      instance_id UUID NOT NULL REFERENCES factory_instances(id) ON DELETE CASCADE,
      request_text TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`
    CREATE TABLE IF NOT EXISTS factory_edit_requests (
      id UUID PRIMARY KEY,
      instance_id UUID NOT NULL REFERENCES factory_instances(id) ON DELETE CASCADE,
      owner_telegram_id BIGINT NOT NULL REFERENCES factory_users(telegram_user_id),
      public_code TEXT NOT NULL,
      request_text TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending','in_progress','completed','rejected')),
      payment_source TEXT NOT NULL CHECK (payment_source IN ('free','paid')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      handled_by BIGINT,
      admin_note TEXT,
      free_credit_window_started_at TIMESTAMPTZ
    )
  `;
  await sql`ALTER TABLE factory_edit_requests ADD COLUMN IF NOT EXISTS free_credit_window_started_at TIMESTAMPTZ`;
  await sql`CREATE INDEX IF NOT EXISTS factory_edit_requests_owner_idx ON factory_edit_requests(owner_telegram_id, created_at DESC)`;
  await sql`CREATE INDEX IF NOT EXISTS factory_edit_requests_instance_idx ON factory_edit_requests(instance_id, created_at DESC)`;
  await sql`CREATE UNIQUE INDEX IF NOT EXISTS factory_edit_requests_one_open_per_instance ON factory_edit_requests(instance_id) WHERE status IN ('pending','in_progress')`;
  await sql`CREATE TABLE IF NOT EXISTS factory_edit_credit_ledger (id BIGSERIAL PRIMARY KEY, instance_id UUID NOT NULL REFERENCES factory_instances(id) ON DELETE CASCADE, owner_telegram_id BIGINT NOT NULL REFERENCES factory_users(telegram_user_id), delta INTEGER NOT NULL, source TEXT NOT NULL CHECK (source IN ('monthly_free','paid_purchase','admin_adjustment','request_consumption','refund')), reference_id UUID, actor_telegram_id BIGINT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`;
  // What the request says about the copy it came from: which code version the
  // customer was running, and whether the change is meant for that instance
  // alone. Existing rows keep the safe default.
  await sql`ALTER TABLE factory_edit_requests ADD COLUMN IF NOT EXISTS scope TEXT NOT NULL DEFAULT 'instance'`;
  await sql`ALTER TABLE factory_edit_requests ADD COLUMN IF NOT EXISTS template_repo TEXT`;
  await sql`ALTER TABLE factory_edit_requests ADD COLUMN IF NOT EXISTS template_commit TEXT`;
  await sql`ALTER TABLE factory_edit_requests ADD COLUMN IF NOT EXISTS template_commit_at TIMESTAMPTZ`;
  await ensureInstanceSwitchSchema(sql);
  await ensureIntakeGateSchema(sql);
  await ensureRequestBridgeSchema(sql);
}

async function ensurePublicCode(instanceId: string, ownerId: number): Promise<string> {
  const existing = await sql`SELECT public_code FROM factory_instances WHERE id=${instanceId} AND owner_telegram_id=${ownerId} LIMIT 1`;
  if (!existing.length) throw new Error("instance_not_found");
  if (existing[0].public_code) return String(existing[0].public_code);
  for (let attempt = 0; attempt < 4; attempt++) {
    const code = `XV-${randomBytes(12).toString("hex").toUpperCase()}`;
    const rows = await sql`
      UPDATE factory_instances SET public_code=${code}, updated_at=NOW()
      WHERE id=${instanceId} AND owner_telegram_id=${ownerId} AND public_code IS NULL
      RETURNING public_code
    `;
    if (rows.length) return String(rows[0].public_code);
    const current = await sql`SELECT public_code FROM factory_instances WHERE id=${instanceId} AND owner_telegram_id=${ownerId} LIMIT 1`;
    if (current[0]?.public_code) return String(current[0].public_code);
  }
  throw new Error("instance_code_generation_failed");
}

export async function showManagedInstance(user: TelegramUser, chatId: number, templateKey: string, messageId?: number): Promise<void> {
  const rows = await sql`
    SELECT id, template_key, status, bot_username, public_code, paid_edit_credits
    FROM factory_instances
    WHERE owner_telegram_id=${user.id} AND template_key=${templateKey}
    LIMIT 1
  `;
  if (!rows.length) {
    await sendMessage(token(), chatId, "لا توجد نسخة مسجلة من هذا القالب.");
    return;
  }
  const row = rows[0];
  const code = await ensurePublicCode(String(row.id), user.id);
  const switches = await listInstanceSwitches(sql, String(row.id));
  const activeSwitches = Object.entries(switches).filter(([, value]) => switchIsOn(value)).map(([key]) => key);
  const creditRows = await getEditCreditStatus(sql, user.id, String(row.id));
  const credits = creditRows[0] ?? { free_credits: 2, paid_edit_credits: row.paid_edit_credits ?? 0, resets_at: null };
  const free = Number(credits.free_credits);
  const paid = Number(credits.paid_edit_credits ?? 0);
  const resetLabel = credits.resets_at
    ? `يتجدد الرصيد بعد ${formatTimeUntil(credits.resets_at)}`
    : "تبدأ دورة الـ24 ساعة عند إرسال أول طلب جديد.";
  const status = String(row.status);
  const statusLabel = status === "active" ? "نشطة" : status === "provisioning" ? "قيد التجهيز" : status === "failed" ? "تعذر تشغيلها" : status;
  const heading = status === "active" ? "تم إنشاء نسختك بنجاح" : status === "failed" ? "تعذر إكمال إنشاء نسختك" : "نسختك قيد التجهيز";
  const text = buildManagedInstanceText({
    heading,
    botLabel: String(row.bot_username ? "@" + row.bot_username : "نسختك"),
    code,
    statusLabel,
    free,
    paid,
    resetLabel,
    activeSwitches,
  });
  const keyboard: InlineButton[][] = [
    [{ text: "⚙️ تعديل على نسختك", callback_data: `edit_start:${row.id}`, style: "success" }],
    [{ text: "شراء تعديلات إضافية", callback_data: `edit_buy:${row.id}` }],
    [{ text: "🗑 حذف البوت من المصنع", callback_data: `delete_bot:${templateKey}`, style: "danger" }],
    [{ text: "العودة إلى بوتاتي", callback_data: "my_bots" }],
  ];
  if (messageId) {
    try { await editMessageText(token(), chatId, messageId, text, keyboard); return; } catch { /* send a fresh screen if the old one cannot be edited */ }
  }
  await sendMessage(token(), chatId, text, keyboard);
}

export async function startEditRequest(user: TelegramUser, chatId: number, instanceId: string): Promise<void> {
  const rows = await sql`SELECT id FROM factory_instances WHERE id=${instanceId} AND owner_telegram_id=${user.id} LIMIT 1`;
  if (!rows.length) {
    await sendMessage(token(), chatId, "النسخة المطلوبة غير موجودة في حسابك.");
    return;
  }
  await sql`
    INSERT INTO factory_edit_drafts(telegram_user_id, instance_id, request_text)
    VALUES (${user.id}, ${instanceId}, NULL)
    ON CONFLICT(telegram_user_id) DO UPDATE SET instance_id=EXCLUDED.instance_id, request_text=NULL, created_at=NOW(), updated_at=NOW()
  `;
  await sendMessage(token(), chatId, "اكتب التعديل اللي محتاجه في نسختك بالتفصيل.\n\nوضح المطلوب والنتيجة اللي تتوقعها. لا ترسل توكن البوت أو أي كلمة سر هنا.");
}

export async function hasEditDraft(userId: number): Promise<boolean> {
  const rows = await sql`SELECT 1 FROM factory_edit_drafts WHERE telegram_user_id=${userId} LIMIT 1`;
  return rows.length > 0;
}

export async function captureEditText(user: TelegramUser, chatId: number, text: string): Promise<void> {
  const clean = text.trim();
  if (clean.length < 20 || clean.length > 2000) {
    await sendMessage(token(), chatId, "اكتب وصفًا من 20 إلى 2000 حرف حتى نقدر نفهم التعديل بدقة.");
    return;
  }
  const rows = await sql`
    UPDATE factory_edit_drafts SET request_text=${clean}, updated_at=NOW()
    WHERE telegram_user_id=${user.id} RETURNING instance_id
  `;
  if (!rows.length) return;
  await sendMessage(token(), chatId,
    `<b>مراجعة طلب التعديل</b>\n\n${escapeHtml(clean)}\n\nهل تريد إرسال الطلب إلى إدارة المصنع؟`,
    [[{ text: "إرسال الطلب", callback_data: "edit_confirm", style: "success" }, { text: "إلغاء", callback_data: "edit_cancel", style: "danger" }]]);
}

export async function cancelEditRequest(user: TelegramUser, chatId: number): Promise<void> {
  await sql`DELETE FROM factory_edit_drafts WHERE telegram_user_id=${user.id}`;
  await sendMessage(token(), chatId, "تم إلغاء طلب التعديل.");
}

export async function confirmEditRequest(user: TelegramUser, chatId: number, messageId?: number): Promise<void> {
  const drafts = await sql`
    SELECT d.instance_id, d.request_text, i.public_code, i.template_key, i.bot_username
    FROM factory_edit_drafts d
    JOIN factory_instances i ON i.id=d.instance_id AND i.owner_telegram_id=d.telegram_user_id
    WHERE d.telegram_user_id=${user.id} AND d.request_text IS NOT NULL
    LIMIT 1
  `;
  if (!drafts.length) {
    await sendMessage(token(), chatId, "لا يوجد طلب تعديل جاهز للإرسال. ابدأ الطلب من صفحة نسختك.");
    return;
  }
  let draft = drafts[0];
  const code = await ensurePublicCode(String(draft.instance_id), user.id);
  // Which code the customer is running at this moment. Best effort and
  // bounded: a GitHub failure must never cost the customer the credit they
  // already spent on this request.
  const templateVersion = await readTemplateVersion(String(draft.template_key));
  const requestId = randomUUID();
  // A conflict or database failure rolls back the request, debit and ledger.
  // Let the webhook retry infrastructure handle errors, including an uncertain
  // commit response. A committed request has already consumed its draft.
  const created = await consumeEditCredit(sql, user.id, requestId);
  if (!created.length) {
    const statusRows = await getEditCreditStatus(sql, user.id, String(draft.instance_id));
    const status = statusRows[0];
    let notice = "لم يتم إنشاء طلب جديد. حدّث صفحة النسخة وحاول مرة أخرى.";
    if (status?.has_open_request) {
      notice = "لديك بالفعل طلب تعديل مفتوح لهذه النسخة. انتظر إغلاقه قبل إرسال طلب آخر.";
    } else if (status && Number(status.free_credits) === 0 && Number(status.paid_edit_credits) === 0) {
      // No purchase path is implied until the owner settles one: the notice
      // says the balance is finished and when it renews, nothing more.
      notice = `استهلكت الطلبين المجانيين المتاحين لك. يتجدد رصيدك بعد ${formatTimeUntil(status.resets_at)}.`;
    }
    await sendMessage(token(), chatId, notice);
    if (messageId) await showManagedInstance(user, chatId, String(draft.template_key), messageId);
    return;
  }
  draft = created[0];
  try {
    await snapshotRequestOrigin(sql, requestId, templateVersion);
  } catch (error) {
    console.error("factory_edit_request_origin_not_recorded", { requestId, errorType: error instanceof Error ? error.name : "unknown" });
  }
  const paymentSource = String(draft.payment_source);
  const adminIdsRaw = (process.env.FACTORY_ADMIN_IDS ?? "").trim();
  const admins = adminIdsRaw.split(",").map((v) => Number(v.trim())).filter((v) => Number.isSafeInteger(v) && v > 0);
  console.info("factory_edit_request_created", {
    requestId, templateKey: String(draft.template_key), paymentSource,
    adminIdsConfigured: adminIdsRaw.length > 0, adminCount: admins.length,
  });
  await sendMessage(token(), chatId, `تم إرسال طلب التعديل بنجاح.\nرمز نسختك: <code>${code}</code>\nرقم الطلب: <code>${requestId.slice(0,8).toUpperCase()}</code>\nسيتم إشعارك عند بدء التنفيذ أو اكتماله.`);
  // Where the reply goes: the customer's chat in their own bot. Stored with
  // the request so a reply can never be addressed from the text of a message.
  try {
    await sql`UPDATE factory_edit_requests SET owner_chat_id=${chatId} WHERE id=${requestId}::uuid`;
  } catch (error) {
    console.error("factory_edit_owner_chat_not_stored", { requestId, errorType: error instanceof Error ? error.name : "unknown" });
  }
  // Read the request before anyone acts on it. The customer's words are data:
  // this produces the structured read and the one reply the customer gets back,
  // and it can never widen the scope, the credit source or a switch. Failures
  // are contained inside runIntakeGateSafely, so the request always proceeds.
  const intake = await runIntakeGateSafely(
    { db: sql, send: (chat, text) => sendMessage(token(), chat, text) },
    {
      requestId,
      instanceId: String(draft.instance_id),
      chatId,
      row: {
        request_text: String(draft.request_text),
        public_code: code,
        template_key: String(draft.template_key),
        scope: String(draft.scope ?? "instance"),
        template_repo: templateVersion?.repo ?? null,
        template_commit: templateVersion?.commit ?? null,
        template_commit_at: templateVersion?.committedAt ?? null,
        bot_username: draft.bot_username ? String(draft.bot_username) : null,
      },
    },
  );
  if (messageId) await showManagedInstance(user, chatId, String(draft.template_key), messageId);
  if (!admins.length) {
    console.error("factory_edit_admins_not_configured", { requestId, envPresent: adminIdsRaw.length > 0, parsedAdminCount: 0 });
  } else {
    const owner = [user.first_name, user.username ? `@${user.username}` : null].filter(Boolean).join(' · ') || String(user.id);
    const message = `<b>طلب تعديل جديد</b>\n\nالنسخة: <code>${code}</code>\nالقالب: <b>${escapeHtml(String(draft.template_key))}</b>\nالبوت: ${escapeHtml(String(draft.bot_username ? "@" + draft.bot_username : "غير محدد"))}\nالمالك: ${escapeHtml(owner)}\nTelegram ID: <code>${user.id}</code>\nمصدر الرصيد: <b>${paymentSource === "free" ? "مجاني" : "مدفوع"}</b>\nرقم الطلب: <code>${requestId}</code>\n\n<b>المطلوب:</b>\n${escapeHtml(String(draft.request_text))}${intakeAdminBlock(intake)}`;
    const keyboard: InlineButton[][] = [
      [{ text: "بدء التنفيذ", callback_data: `edit_admin:in_progress:${requestId}`, style: "primary" }],
      [{ text: "اكتمل التعديل", callback_data: `edit_admin:completed:${requestId}`, style: "success" }, { text: "رفض الطلب", callback_data: `edit_admin:rejected:${requestId}`, style: "danger" }],
      ...(intake.deliveryStatus === "held"
        ? [[
            { text: "إرسال رسالة التوضيح للعميل", callback_data: `intake_admin:send:${requestId}`, style: "primary" },
            { text: "تجاهلها", callback_data: `intake_admin:skip:${requestId}`, style: "danger" },
          ] as InlineButton[]]
        : []),
    ];
    let adminDelivered = 0;
    for (const adminId of admins) {
      try {
        await sendMessage(token(), adminId, message, keyboard);
        adminDelivered++;
      } catch (error) {
        const messageText = error instanceof Error ? error.message : "";
        const safeCode = messageText.match(/^telegram_[a-zA-Z]+_failed_\d+/)?.[0] ?? null;
        console.error("factory_edit_admin_delivery_failed", {
          requestId, adminId, errorType: error instanceof Error ? error.name : "unknown",
          errorCode: safeCode,
        });
      }
    }
    console.info("factory_edit_admin_delivery_summary", { requestId, adminCount: admins.length, delivered: adminDelivered, failed: admins.length - adminDelivered });
  }
  // Optional intake email copy. Runs only when EDIT_INTAKE_EMAIL_ENABLED is
  // set. It is a single guarded database insert AFTER all Telegram messages,
  // so it adds no network calls to the customer/admin path; the actual email
  // send happens in the webhook's post-processing pass and the cron route.
  await enqueueEditIntakeSafely(sql, {
    requestId,
    publicCode: code,
    templateKey: String(draft.template_key),
    botUsername: draft.bot_username ? String(draft.bot_username) : null,
    paymentSource,
    requestText: String(draft.request_text),
    createdAt: draft.created_at as Date,
  });
}

export async function handleAdminEditAction(admin: TelegramUser, chatId: number, action: string, requestId: string): Promise<void> {
  const allowed = (process.env.FACTORY_ADMIN_IDS ?? "").split(",").some((v) => v.trim() === String(admin.id));
  if (!allowed) return;
  if (!["in_progress", "completed", "rejected"].includes(action)) return;
  const rows = await transitionEditRequest(sql, admin.id, action, requestId);
  if (!rows.length) {
    await sendMessage(token(), chatId, "الطلب غير موجود أو تم إغلاقه بالفعل.");
    return;
  }
  const row = rows[0];
  // No network here: it only marks the mirrored issue as needing a status
  // update, and the outbox processor does the comment and close.
  await markIssueSync(sql, requestId, action);
  const labels: Record<string,string> = { in_progress: "بدأنا تنفيذ التعديل على نسختك.", completed: "اكتمل التعديل على نسختك.", rejected: "تعذر قبول طلب التعديل. أُعيد الرصيد المجاني إذا كان ضمن نافذة الـ24 ساعة الحالية، أو أُعيد الرصيد المدفوع بالكامل." };
  await sendMessage(token(), Number(row.owner_telegram_id), `${labels[action]}\nرمز النسخة: <code>${escapeHtml(String(row.public_code))}</code>`);
  await sendMessage(token(), chatId, action === "completed" ? "تم تسجيل اكتمال الطلب وإبلاغ صاحبه." : action === "rejected" ? "تم رفض الطلب وإبلاغ صاحبه." : "تم تحويل الطلب إلى قيد التنفيذ.");
}

export async function showEditPurchaseInfo(user: TelegramUser, chatId: number, instanceId: string): Promise<void> {
  const rows = await sql`SELECT public_code FROM factory_instances WHERE id=${instanceId} AND owner_telegram_id=${user.id} LIMIT 1`;
  if (!rows.length) return;
  const code = await ensurePublicCode(instanceId, user.id);
  const contact = process.env.FACTORY_SUPPORT_USERNAME ?? "";
  const suffix = contact ? `\nتواصل مع الإدارة: @${escapeHtml(contact.replace(/^@/, ""))}` : "\nأرسل للإدارة رمز نسختك لشراء رصيد إضافي.";
  await sendMessage(token(), chatId, `لشراء تعديلات إضافية لنسختك، أرسل رمز النسخة <code>${code}</code> للإدارة.${suffix}`);
}

export async function grantPaidCredits(admin: TelegramUser, chatId: number, publicCode: string, amount: number): Promise<void> {
  const allowed = (process.env.FACTORY_ADMIN_IDS ?? "").split(",").some((v) => v.trim() === String(admin.id));
  if (!allowed || !/^[A-Z0-9-]{8,32}$/.test(publicCode) || !Number.isSafeInteger(amount) || amount < 1 || amount > 100) {
    await sendMessage(token(), chatId, "صيغة الأمر غير صحيحة أو لا تملك صلاحية التنفيذ. الصيغة: /grant_edits XV-CODE 5");
    return;
  }
  const rows = await sql`UPDATE factory_instances SET paid_edit_credits=paid_edit_credits+${amount}, updated_at=NOW() WHERE public_code=${publicCode} RETURNING id, owner_telegram_id`;
  if (!rows.length) { await sendMessage(token(), chatId, "لم يتم العثور على نسخة بهذا الرمز."); return; }
  await sql`INSERT INTO factory_edit_credit_ledger(instance_id, owner_telegram_id, delta, source, actor_telegram_id) VALUES (${rows[0].id}, ${rows[0].owner_telegram_id}, ${amount}, 'paid_purchase', ${admin.id})`;
  await sendMessage(token(), chatId, `تم إضافة ${amount} رصيد تعديل مدفوع للنسخة <code>${escapeHtml(publicCode)}</code>.`);
  await sendMessage(token(), Number(rows[0].owner_telegram_id), `تم إضافة ${amount} رصيد تعديل مدفوع إلى نسختك. رمز النسخة: <code>${escapeHtml(publicCode)}</code>`);
}

// Per-instance switches, set by the owner from Telegram when an edit is
// deployed behind one. The public code identifies the instance; the admin id
// is what authorizes the change.
export async function setInstanceSwitchFromAdmin(admin: TelegramUser, chatId: number, args: string[]): Promise<void> {
  const allowed = (process.env.FACTORY_ADMIN_IDS ?? "").split(",").some((value) => value.trim() === String(admin.id));
  if (!allowed) {
    await sendMessage(token(), chatId, "الأمر ده للإدارة فقط.");
    return;
  }
  const publicCode = String(args[0] ?? "").trim().toUpperCase();
  if (!publicCode) {
    await sendMessage(token(), chatId, "الصيغة: <code>/switch XV-CODE key=on</code>\nأو <code>/switch XV-CODE</code> لعرض المفاتيح، أو <code>key=delete</code> لشيل مفتاح.");
    return;
  }
  const target = await resolveInstanceByPublicCode(sql, publicCode);
  if (!target) {
    await sendMessage(token(), chatId, "مفيش نسخة بالرمز ده.");
    return;
  }
  const assignment = String(args[1] ?? "").trim();
  if (!assignment) {
    const switches = await listInstanceSwitches(sql, target.instanceId);
    const entries = Object.entries(switches);
    const body = entries.length
      ? entries.map(([key, value]) => `<code>${escapeHtml(key)}</code> = <b>${escapeHtml(value)}</b>`).join("\n")
      : "مفيش أي مفتاح على النسخة دي، يعني النسخة بتشتغل بالكود الأساسي زي ما هو.";
    await sendMessage(token(), chatId, `<b>مفاتيح النسخة</b> <code>${escapeHtml(publicCode)}</code>\n\n${body}`);
    return;
  }
  const separator = assignment.indexOf("=");
  const key = (separator === -1 ? assignment : assignment.slice(0, separator)).trim().toLowerCase();
  const value = separator === -1 ? "" : assignment.slice(separator + 1).trim();
  if (!isValidSwitchKey(key)) {
    await sendMessage(token(), chatId, "اسم المفتاح بحروف إنجليزي صغيرة وأرقام و _، من 3 لـ41 حرف، ويبدأ بحرف.");
    return;
  }
  if (!value || value.toLowerCase() === "delete") {
    const removed = await deleteInstanceSwitch(sql, target.instanceId, key);
    await sendMessage(token(), chatId, removed
      ? `اتشال المفتاح <code>${escapeHtml(key)}</code> من <code>${escapeHtml(publicCode)}</code>. النسخة رجعت للسلوك الأساسي.`
      : `المفتاح <code>${escapeHtml(key)}</code> مش موجود على النسخة دي أصلاً.`);
    return;
  }
  const stored = await setSwitchForPublicCode(sql, { publicCode, key, value, updatedBy: admin.id });
  if (!stored) {
    await sendMessage(token(), chatId, "القيمة غير مقبولة، أو النسخة وصلت للحد الأقصى من المفاتيح.");
    return;
  }
  await sendMessage(token(), chatId, `اتضبط <code>${escapeHtml(stored.key)}</code> = <b>${escapeHtml(stored.value)}</b> على <code>${escapeHtml(publicCode)}</code> بس، وباقي النسخ زي ما هي.`);
}

// The clarification message is part of what the admin sees with the request,
// so the gate's read and the exact words that went (or would go) to the
// customer never live only inside the pipeline.
function intakeAdminBlock(intake: IntakeGateResult): string {
  if (!intake.ran || !intake.decision) return "";
  const lines = ["", "<b>قراءة الطلب:</b> " + escapeHtml(DECISION_LABELS[intake.decision])];
  if (intake.riskCodes.length) lines.push("<b>إشارات في النص:</b> " + escapeHtml(intake.riskCodes.join(", ")));
  const gaps = [...intake.ambiguity, ...intake.missingFacts];
  if (gaps.length) lines.push("<b>ناقص:</b> " + escapeHtml(gaps.join(", ")));
  const status = intake.delivered
    ? "اتبعتت للعميل"
    : intake.deliveryStatus === "held"
      ? "مستنية موافقتك"
      : intake.deliveryStatus === "failed"
        ? "فشل الإرسال"
        : "لسه ما اتبعتتش";
  lines.push(`<b>رسالة التوضيح:</b> ${status}`, escapeHtml(intake.clarification));
  return "\n" + lines.join("\n");
}

// Owner decision on a held clarification message. Only an id in
// FACTORY_ADMIN_IDS can release one, and a message that already went out is
// never sent twice.
export async function handleIntakeAdminAction(admin: TelegramUser, chatId: number, action: string, requestId: string): Promise<void> {
  const allowed = (process.env.FACTORY_ADMIN_IDS ?? "").split(",").some((value) => value.trim() === String(admin.id));
  if (!allowed) return;
  if (action !== "send" && action !== "skip") return;
  const stored = await loadIntakeRead(sql, requestId);
  if (!stored) {
    await sendMessage(token(), chatId, "مفيش قراءة محفوظة للطلب ده.");
    return;
  }
  if (stored.delivery_status === "sent") {
    await sendMessage(token(), chatId, "رسالة التوضيح دي اتبعتت للعميل بالفعل.");
    return;
  }
  if (action === "skip") {
    await markIntakeDelivery(sql, requestId, "skipped", admin.id);
    await sendMessage(token(), chatId, "تم تجاهل رسالة التوضيح، ومفيش حاجة اتبعتت للعميل.");
    return;
  }
  const rows = await sql`SELECT owner_telegram_id FROM factory_edit_requests WHERE id=${requestId}::uuid LIMIT 1`;
  if (!rows.length) {
    await sendMessage(token(), chatId, "الطلب مش موجود.");
    return;
  }
  try {
    await sendMessage(token(), Number(rows[0].owner_telegram_id), stored.clarification);
    await markIntakeDelivery(sql, requestId, "sent", admin.id);
    await sendMessage(token(), chatId, "اتبعتت رسالة التوضيح للعميل.");
  } catch (error) {
    console.error("factory_intake_admin_send_failed", { requestId, errorType: error instanceof Error ? error.name : "unknown" });
    await markIntakeDelivery(sql, requestId, "failed", admin.id);
    await sendMessage(token(), chatId, "تعذر إرسال رسالة التوضيح للعميل.");
  }
}
