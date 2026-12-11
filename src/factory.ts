import { randomUUID } from "node:crypto";
import { sql } from "./db.js";
import { decryptToken, encryptToken, signServiceRequest } from "./security.js";
import { getBotIdentity, getChannelMembership, sendMessage, editMessageText, type InlineButton, type TelegramUser } from "./telegram.js";
import { isFactoryAdmin } from "./subscription.js";
import { diagnosticCode } from "./diagnostics.js";
import { getTemplateDefinition, templateMenuRecord } from "./engines/template_registry.js";
import { checkTemplateReadiness, validateProvisionInput, validateProvisionResponse, validateProvisionStatus, validateProvisionUrl } from "./engines/provision_contract.js";

export const TEMPLATES = templateMenuRecord();
type TemplateKey = string;

const factoryToken = () => process.env.FACTORY_BOT_TOKEN ?? "";
const channel = () => process.env.REQUIRED_CHANNEL_ID ?? "@K_J6k";
const channelUrl = () => process.env.REQUIRED_CHANNEL_URL ?? "https://t.me/K_J6k";

const subscriptionPrompt = "🔐 <b>التحقق من صلاحية الدخول</b>\n\n<b>أهلاً بك في مصنع البوتات</b>\nللاستمرار، اشترك في القناة الرسمية أولاً، ثم اضغط «تحقق من الاشتراك».\n\n👑 <b>مالك القناة ومشرفوها:</b> دخول مباشر عند تأكيد صلاحياتهم من Telegram.";

const subscriptionKeyboard = [[
  { text: "الاشتراك في القناة", url: channelUrl() },
  { text: "تحقق من الاشتراك", callback_data: "check_subscription" },
]];

export async function requireMembership(user: TelegramUser, chatId: number, messageId?: number): Promise<boolean> {
  if (isFactoryAdmin(user.id, process.env.FACTORY_ADMIN_IDS)) return true;
  try {
    if (await getChannelMembership(factoryToken(), channel(), user.id)) return true;
  } catch { /* A Telegram membership lookup failure must not grant access. */ }

  const saved = messageId === undefined
    ? await sql`SELECT menu_message_id FROM factory_users WHERE telegram_user_id=${user.id} LIMIT 1`
    : [];
  const targetId = messageId ?? (saved[0]?.menu_message_id ? Number(saved[0].menu_message_id) : undefined);
  if (targetId !== undefined) {
    try {
      await editMessageText(factoryToken(), chatId, targetId, subscriptionPrompt, subscriptionKeyboard);
      await sql`UPDATE factory_users SET menu_message_id=${targetId}, updated_at=NOW() WHERE telegram_user_id=${user.id}`;
    } catch {
      console.warn("factory_subscription_prompt_edit_failed");
    }
  } else {
    const sent = await sendMessage(factoryToken(), chatId, subscriptionPrompt, subscriptionKeyboard);
    await sql`UPDATE factory_users SET menu_message_id=${sent.message_id}, updated_at=NOW() WHERE telegram_user_id=${user.id}`;
  }
  return false;
}

const welcomeText = "~ اهلا بك في اقوى صانع بوتات .\n~ اصنع بوتك الان وبخطوة واحدة .\n~ فقط ارسل التوكن ♡ .";
const mainMenuKeyboard = [
  [
    { text: "🤖 إنشاء بوت جديد", callback_data: "create_bot" },
    { text: "📋 بوتاتي", callback_data: "my_bots" },
  ],
];

async function renderScreen(user: TelegramUser, chatId: number, text: string, keyboard: InlineButton[][], messageId?: number): Promise<void> {
  const saved = messageId === undefined
    ? await sql`SELECT menu_message_id FROM factory_users WHERE telegram_user_id=${user.id} LIMIT 1`
    : [];
  const targetId = messageId ?? (saved[0]?.menu_message_id ? Number(saved[0].menu_message_id) : undefined);
  if (targetId !== undefined) {
    try {
      await editMessageText(factoryToken(), chatId, targetId, text, keyboard);
      await sql`UPDATE factory_users SET menu_message_id=${targetId}, updated_at=NOW() WHERE telegram_user_id=${user.id}`;
      return;
    } catch (error) {
      if (error instanceof Error && error.message.includes("message is not modified")) return;
      console.warn("factory_screen_edit_failed", { userId: user.id, messageId: targetId });
    }
  }
  const sent = await sendMessage(factoryToken(), chatId, text, keyboard);
  await sql`UPDATE factory_users SET menu_message_id=${sent.message_id}, updated_at=NOW() WHERE telegram_user_id=${user.id}`;
}

export async function start(user: TelegramUser, chatId: number, messageId?: number): Promise<void> {
  if (!(await requireMembership(user, chatId, messageId))) return;
  await sql`
    INSERT INTO factory_users(telegram_user_id, username, first_name)
    VALUES (${user.id}, ${user.username ?? null}, ${user.first_name ?? null})
    ON CONFLICT(telegram_user_id) DO UPDATE SET username=EXCLUDED.username, first_name=EXCLUDED.first_name, updated_at=NOW()
  `;
  await renderScreen(user, chatId, welcomeText, mainMenuKeyboard, messageId);
}

function templateKeyboard() {
  return Object.entries(TEMPLATES).map(([key, item]) => [{ text: item.title, callback_data: `template:${key}` }]);
}

export async function showMyBots(user: TelegramUser, chatId: number, messageId?: number): Promise<void> {
  if (!(await requireMembership(user, chatId, messageId))) return;
  const rows = await sql`
    SELECT template_key, status, bot_username
    FROM factory_instances
    WHERE owner_telegram_id=${user.id}
    ORDER BY created_at DESC
  `;
  const keyboard = rows.map((row) => {
    const key = String(row.template_key);
    const title = TEMPLATES[key]?.title ?? key;
    const username = row.bot_username ? ` @${String(row.bot_username)}` : "";
    return [{ text: `${title} · ${statusArabic(String(row.status))}${username}`.slice(0, 64), callback_data: `instance:${key}` }];
  });
  keyboard.push([{ text: "إنشاء بوت جديد", callback_data: "create_bot" }]);
  keyboard.push([{ text: "القائمة الرئيسية", callback_data: "main_menu" }]);
  const summary = rows.map((row) => {
    const key = String(row.template_key);
    const title = TEMPLATES[key]?.title ?? key;
    return `• <b>${escapeHtml(title)}</b> — ${statusArabic(String(row.status))}${row.bot_username ? ` — @${escapeHtml(String(row.bot_username))}` : ""}`;
  }).join("\n");
  const message = rows.length
    ? `<b>بوتاتك المسجلة</b>\n\n${summary}\n\nاختار أي بوت لعرض تفاصيله:`
    : "لسه معملتش أي بوت. اضغط «إنشاء بوت جديد» عشان تختار القالب وتبدأ.";
  await renderScreen(user, chatId, message, keyboard, messageId);
}

export async function showTemplate(user: TelegramUser, chatId: number, key: string, messageId?: number): Promise<void> {
  if (!(await requireMembership(user, chatId, messageId))) return;
  if (!getTemplateDefinition(key)) return;
  const template = key as TemplateKey;
  const existing = await sql`SELECT status, bot_username FROM factory_instances WHERE owner_telegram_id=${user.id} AND template_key=${template} LIMIT 1`;
  if (existing.length) {
    const row = existing[0];
    const message = `لديك بالفعل نسخة من قالب ${TEMPLATES[template].title}.\nالحالة: ${statusArabic(String(row.status))}${row.bot_username ? `\nالبوت: @${escapeHtml(String(row.bot_username))}` : ""}\nلا يمكن إنشاء نسخة ثانية من نفس القالب.`;
    const keyboard = [
      ...(String(row.status) === "failed" ? [[{ text: "إعادة محاولة التصنيع", callback_data: `retry:${template}` }]] : []),
      [{ text: "العودة للقوالب", callback_data: "templates" }],
      [{ text: "القائمة الرئيسية", callback_data: "main_menu" }],
    ];
    await renderScreen(user, chatId, message, keyboard, messageId);
    return;
  }
  await sql`
    INSERT INTO factory_pending_actions(telegram_user_id, action, template_key)
    VALUES (${user.id}, 'awaiting_token', ${template})
    ON CONFLICT(telegram_user_id) DO UPDATE SET action='awaiting_token', template_key=EXCLUDED.template_key, created_at=NOW()
  `;
  const description = TEMPLATES[template].description;
  const message = `<b>${escapeHtml(TEMPLATES[template].title)}</b>\n\n${escapeHtml(description)}\n\nابعت التوكن للتفعيل`;
  const keyboard = [[{ text: "إلغاء", callback_data: "cancel_creation" }], [{ text: "العودة للقوالب", callback_data: "templates" }]];
  await renderScreen(user, chatId, message, keyboard, messageId);
}

export async function showTemplates(user: TelegramUser, chatId: number, messageId?: number): Promise<void> {
  if (!(await requireMembership(user, chatId, messageId))) return;
  const message = "<b>اختار البوت اللي حابب تنشئه</b>\n\nاضغط على اسم البوت لعرض وصفه وبدء التفعيل.";
  const keyboard = [
    ...Object.entries(TEMPLATES).map(([key, item]) => [{ text: item.title, callback_data: `template:${key}` }]),
    [{ text: "القائمة الرئيسية", callback_data: "main_menu" }],
  ];
  await renderScreen(user, chatId, message, keyboard, messageId);
}

export async function submitToken(user: TelegramUser, chatId: number, rawToken: string): Promise<void> {
  if (!(await requireMembership(user, chatId))) return;
  const pending = await sql`SELECT template_key FROM factory_pending_actions WHERE telegram_user_id=${user.id} AND action='awaiting_token' LIMIT 1`;
  if (!pending.length) return;
  const template = String(pending[0].template_key) as TemplateKey;
  const input = validateProvisionInput({ ownerId: user.id, templateKey: template, token: rawToken });
  if (!input.ok) {
    await renderScreen(user, chatId, "تعذّر التحقق من بيانات التصنيع. تأكد من اختيار قالب مسجل وإرسال توكن صحيح.", [[{ text: "إلغاء", callback_data: "cancel_creation" }]]);
    return;
  }
  const token = input.value.token;

  let identity: TelegramUser;
  try { identity = await getBotIdentity(token); }
  catch {
    await renderScreen(user, chatId, "التوكن غير صالح أو تعذر الوصول إلى Telegram. راجع التوكن وحاول مرة أخرى.", [[{ text: "إلغاء", callback_data: "cancel_creation" }]]);
    return;
  }
  if (!identity.is_bot) {
    await renderScreen(user, chatId, "التوكن لا يعود إلى بوت صالح. أرسل توكن بوت من BotFather.", [[{ text: "إلغاء", callback_data: "cancel_creation" }]]);
    return;
  }

  const requestId = randomUUID();
  const instanceId = randomUUID();
  const encrypted = encryptToken(token);
  try {
    const inserted = await sql`
      INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, bot_id, bot_username, encrypted_token)
      VALUES (${instanceId}, ${user.id}, ${template}, 'provisioning', ${requestId}, ${identity.id}, ${identity.username ?? null}, ${encrypted})
      ON CONFLICT (owner_telegram_id, template_key) WHERE status <> 'failed' DO NOTHING
      RETURNING id
    `;
    if (!inserted.length) {
      await renderScreen(user, chatId, "لديك بالفعل نسخة محجوزة أو منشأة من هذا القالب. لن يتم إنشاء نسخة مكررة.", [[{ text: "بوتاتي", callback_data: "my_bots" }]]);
      return;
    }
    await sql`DELETE FROM factory_pending_actions WHERE telegram_user_id=${user.id}`;
    await renderScreen(user, chatId,
      `تم التحقق من التوكن بنجاح للبوت @${escapeHtml(identity.username ?? "بدون اسم")}.\n\nحُجز طلب التصنيع بأمان. جارٍ تجهيز الربط مع محرك القالب؛ لن نعلن نجاح التشغيل قبل تأكيد الخدمة الأصلية.`,
      [[{ text: "حالة النسخة", callback_data: `instance:${template}` }, { text: "القوالب", callback_data: "templates" }]]);
    await provisionTemplate(template, { requestId, ownerId: user.id, token, identity });
    await showInstance(user, chatId, template);
  } catch (error) {
    const code = safeCode(error);
    await sql`UPDATE factory_instances SET status='failed', safe_error_code=${code}, updated_at=NOW() WHERE request_id=${requestId}`;
    await renderScreen(user, chatId, "تعذر إكمال حجز النسخة بسبب خطأ داخلي آمن. احتفظنا برمز الخطأ: " + code, [[{ text: "بوتاتي", callback_data: "my_bots" }]]);
  }
}

async function provisionTemplate(
  template: TemplateKey,
  payload: { requestId: string; ownerId: number; token: string; identity: TelegramUser },
): Promise<void> {
  const definition = getTemplateDefinition(template);
  if (!definition) {
    await sql`UPDATE factory_instances SET status='failed', safe_error_code='TEMPLATE_NOT_REGISTERED', updated_at=NOW() WHERE request_id=${payload.requestId}`;
    return;
  }
  const url = process.env[definition.provisionUrlEnv];
  if (!url) {
    console.error(JSON.stringify({ event: "factory_source_provision_config_missing", request_id: payload.requestId, template, env_key: definition.provisionUrlEnv }));
    await sql`UPDATE factory_instances SET status='failed', safe_error_code='SOURCE_ADAPTER_NOT_CONFIGURED', updated_at=NOW() WHERE request_id=${payload.requestId}`;
    return;
  }

  const startedAt = Date.now();
  const endpoint = validateProvisionUrl(url);
  if (!endpoint) {
    console.error(JSON.stringify({ event: "factory_source_provision_bad_url", request_id: payload.requestId, template }));
    await sql`UPDATE factory_instances SET status='failed', safe_error_code='SOURCE_URL_INVALID', updated_at=NOW() WHERE request_id=${payload.requestId}`;
    return;
  }

  const readiness = await checkTemplateReadiness(endpoint, definition);
  if (!readiness.ok) {
    console.error(JSON.stringify({ event: "factory_source_readiness_failed", request_id: payload.requestId, template, failure_code: readiness.code }));
    await sql`UPDATE factory_instances SET status='failed', safe_error_code=${readiness.code}, updated_at=NOW() WHERE request_id=${payload.requestId}`;
    return;
  }

  const body = JSON.stringify({
    contract_version: definition.contractVersion,
    request_id: payload.requestId,
    owner_telegram_id: payload.ownerId,
    template,
    bot_token: payload.token,
  });
  const path = endpoint.pathname;
  let response: Response;
  try {
    const signed = signServiceRequest("POST", path, body);
    response = await fetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        "content-type": "application/json",
        "accept": "application/json",
        "x-factory-timestamp": signed.timestamp,
        "x-factory-signature": signed.signature,
        "idempotency-key": payload.requestId,
        "x-factory-contract-version": String(definition.contractVersion),
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const failure = error instanceof Error && error.name === "TimeoutError" ? "UPSTREAM_TIMEOUT"
      : error instanceof TypeError ? "UPSTREAM_NETWORK_ERROR" : "UPSTREAM_REQUEST_ERROR";
    console.error(JSON.stringify({ event: "factory_source_provision_transport_error", request_id: payload.requestId, template, host: endpoint.host, path, failure, duration_ms: Date.now() - startedAt }));
    await sql`UPDATE factory_instances SET status='failed', safe_error_code=${failure}, updated_at=NOW() WHERE request_id=${payload.requestId}`;
    return;
  }
  if (!response.ok) {
    let upstreamCode = "UNCLASSIFIED";
    try {
      const upstream = await response.clone().json() as Record<string, unknown>;
      upstreamCode = diagnosticCode(upstream.error_code ?? upstream.code ?? upstream.error);
    } catch { /* Never log raw response bodies. */ }
    console.error(JSON.stringify({ event: "factory_source_provision_rejected", request_id: payload.requestId, template, host: endpoint.host, path, http_status: response.status, upstream_error_code: upstreamCode, duration_ms: Date.now() - startedAt }));
    await sql`UPDATE factory_instances SET status='failed', safe_error_code='SOURCE_PROVISION_FAILED', updated_at=NOW() WHERE request_id=${payload.requestId}`;
    return;
  }

  let rawResult: unknown;
  try {
    rawResult = await response.json();
  } catch {
    console.error(JSON.stringify({ event: "factory_source_provision_invalid_json", request_id: payload.requestId, template, host: endpoint.host, path, http_status: response.status, duration_ms: Date.now() - startedAt }));
    await sql`UPDATE factory_instances SET status='failed', safe_error_code='SOURCE_RESPONSE_INVALID_JSON', updated_at=NOW() WHERE request_id=${payload.requestId}`;
    return;
  }

  const contract = validateProvisionResponse(rawResult, {
    requestId: payload.requestId,
    ownerId: payload.ownerId,
    botId: payload.identity.id,
    botUsername: payload.identity.username,
    template: definition,
  });
  if (!contract.ok) {
    console.error(JSON.stringify({ event: "factory_source_contract_rejected", request_id: payload.requestId, template, host: endpoint.host, path, http_status: response.status, failure_code: contract.code, duration_ms: Date.now() - startedAt }));
    await sql`UPDATE factory_instances SET status='failed', safe_error_code=${contract.code}, updated_at=NOW() WHERE request_id=${payload.requestId}`;
    return;
  }

  const result = contract.value;
  console.info(JSON.stringify({ event: "factory_source_provision_accepted", request_id: payload.requestId, template, host: endpoint.host, path, http_status: response.status, source_status: result.status, duration_ms: Date.now() - startedAt }));
  // A template with no status endpoint has nothing to ask later, so an answer
  // that is not active can never resolve itself by waiting: it is a failure now,
  // with the reason recorded, instead of a copy that sits in provisioning for
  // ever and never serves anyone.
  if (result.status !== "active" && definition.readiness?.kind === "provision-only") {
    console.error(JSON.stringify({ event: "factory_source_not_active", request_id: payload.requestId, template, source_status: result.status }));
    await sql`UPDATE factory_instances SET status='failed', safe_error_code='SOURCE_NOT_ACTIVE', source_instance_id=${result.instanceId}, updated_at=NOW() WHERE request_id=${payload.requestId}`;
    return;
  }
  const state = result.status === "active" ? "active" : "provisioning";
  await sql`UPDATE factory_instances SET status=${state}, source_instance_id=${result.instanceId}, bot_id=${result.botId}, bot_username=${result.botUsername ?? null}, safe_error_code=NULL, updated_at=NOW() WHERE request_id=${payload.requestId}`;
}



async function refreshDownloadStatus(requestId: string): Promise<void> {
  const base = process.env.DOWNLOAD_PROVISION_URL;
  const baseUrl = base ? validateProvisionUrl(base) : null;
  const template = getTemplateDefinition("download");
  if (!baseUrl || !template) return;

  try {
    const expectedRows = await sql`
      SELECT owner_telegram_id, bot_id, bot_username, source_instance_id, template_key
      FROM factory_instances WHERE request_id=${requestId} LIMIT 1
    `;
    if (!expectedRows.length || String(expectedRows[0].template_key) !== "download") return;
    const expected = expectedRows[0];
    const ownerId = Number(expected.owner_telegram_id);
    const botId = Number(expected.bot_id);
    if (!Number.isSafeInteger(ownerId) || ownerId <= 0 || !Number.isSafeInteger(botId) || botId <= 0) return;

    const endpoint = new URL(`/internal/factory/status/${encodeURIComponent(requestId)}`, baseUrl.origin);
    const signed = signServiceRequest("GET", endpoint.pathname, "");
    const response = await fetch(endpoint, {
      method: "GET",
      redirect: "error",
      headers: {
        accept: "application/json",
        "x-factory-timestamp": signed.timestamp,
        "x-factory-signature": signed.signature,
        "x-factory-contract-version": String(template.contractVersion),
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return;

    const rawResult: unknown = await response.json();
    const contract = validateProvisionStatus(rawResult, {
      requestId,
      ownerId,
      botId,
      botUsername: typeof expected.bot_username === "string" ? expected.bot_username : undefined,
      template,
    });
    if (!contract.ok) {
      console.error(JSON.stringify({
        event: "factory_source_status_contract_rejected",
        request_id: requestId,
        failure_code: contract.code,
      }));
      await sql`
        UPDATE factory_instances SET status='failed', safe_error_code=${contract.code}, updated_at=NOW()
        WHERE request_id=${requestId} AND owner_telegram_id=${ownerId}
      `;
      return;
    }
    if (expected.source_instance_id
      && String(expected.source_instance_id) !== contract.value.instanceId) {
      await sql`
        UPDATE factory_instances SET status='failed', safe_error_code='SOURCE_STATUS_INSTANCE_MISMATCH', updated_at=NOW()
        WHERE request_id=${requestId} AND owner_telegram_id=${ownerId}
      `;
      return;
    }

    await sql`
      UPDATE factory_instances SET status=${contract.value.status},
        source_instance_id=${contract.value.instanceId},
        bot_id=${contract.value.botId},
        bot_username=${contract.value.botUsername ?? null},
        safe_error_code=${contract.value.errorCode ?? null}, updated_at=NOW()
      WHERE request_id=${requestId} AND owner_telegram_id=${ownerId}
    `;
  } catch {
    // Status refresh is best-effort; the durable source record remains authoritative.
  }
}

// How long a copy may sit in provisioning before the factory calls it failed.
export const PROVISIONING_DEADLINE_MINUTES = 30;

// The clock that was missing. A copy was asked once, and if the source answered
// anything other than active nothing ever asked again: the row sat in
// provisioning with no error and no update, which is exactly what happened to
// his download copy since 18 November. This refreshes what can be refreshed
// first, so a copy the source has since activated becomes active, and only then
// fails what is still not active past the deadline, with a reason.
export async function reconcileProvisioning(): Promise<{ checked: number; refreshed: number; failed: number }> {
  const rows = await sql`
    SELECT request_id, template_key, created_at, updated_at
    FROM factory_instances WHERE status='provisioning'
  `;
  let refreshed = 0;
  let failed = 0;
  for (const row of rows) {
    const requestId = String(row.request_id);
    if (String(row.template_key) === "download") {
      await refreshDownloadStatus(requestId);
      refreshed += 1;
    }
    const current = await sql`SELECT status, created_at FROM factory_instances WHERE request_id=${requestId} LIMIT 1`;
    if (!current.length || String(current[0].status) !== "provisioning") continue;
    const started = new Date(String(current[0].created_at)).getTime();
    if (!Number.isFinite(started)) continue;
    const minutes = (Date.now() - started) / 60_000;
    if (minutes < PROVISIONING_DEADLINE_MINUTES) continue;
    await sql`UPDATE factory_instances SET status='failed', safe_error_code='PROVISIONING_TIMEOUT', updated_at=NOW() WHERE request_id=${requestId}`;
    console.warn(JSON.stringify({ event: "factory_provisioning_timed_out", request_id: requestId, template: String(row.template_key), minutes: Math.round(minutes) }));
    failed += 1;
  }
  return { checked: rows.length, refreshed, failed };
}

export async function showInstance(user: TelegramUser, chatId: number, template: string, messageId?: number): Promise<void> {
  if (!(await requireMembership(user, chatId, messageId))) return;
  if (!getTemplateDefinition(template)) return;
  const key = template as TemplateKey;
  let rows = await sql`SELECT request_id, status, bot_username, safe_error_code FROM factory_instances WHERE owner_telegram_id=${user.id} AND template_key=${key} LIMIT 1`;
  if (!rows.length) {
    const message = "لا توجد نسخة مسجلة من هذا القالب.";
    await renderScreen(user, chatId, message, [[{ text: "العودة لبوتاتي", callback_data: "my_bots" }]], messageId);
    return;
  }
  if (key === "download" && ["provisioning", "active"].includes(String(rows[0].status))) {
    await refreshDownloadStatus(String(rows[0].request_id));
    rows = await sql`SELECT request_id, status, bot_username, safe_error_code FROM factory_instances WHERE owner_telegram_id=${user.id} AND template_key=${key} LIMIT 1`;
  }
  const row = rows[0];
  const keyboard = [
    ...(String(row.status) === "failed" ? [[{ text: "إعادة محاولة التصنيع", callback_data: `retry:${template}`, style: "success" as const }]] : []),
    ...(String(row.status) === "provisioning" ? [[{ text: "تحديث الحالة", callback_data: `instance:${template}` }]] : []),
    [{ text: "🗑 حذف البوت من المصنع", callback_data: `delete_bot:${template}`, style: "danger" as const }],
    [{ text: "العودة إلى بوتاتي", callback_data: "my_bots" }],
  ];
  const message = `القالب: ${TEMPLATES[template as TemplateKey]?.title ?? template}\nالحالة: ${statusArabic(String(row.status))}\nالبوت: ${row.bot_username ? "@" + escapeHtml(String(row.bot_username)) : "لم يتم تفعيله بعد"}${row.safe_error_code ? "\nرمز الحالة: " + escapeHtml(String(row.safe_error_code)) : ""}`;
  await renderScreen(user, chatId, message, keyboard, messageId);
}

export async function confirmDeleteBot(user: TelegramUser, chatId: number, template: string, messageId?: number): Promise<void> {
  if (!(await requireMembership(user, chatId, messageId))) return;
  if (!getTemplateDefinition(template)) return;
  const rows = await sql`
    SELECT bot_username, status
    FROM factory_instances
    WHERE owner_telegram_id=${user.id} AND template_key=${template}
    LIMIT 1
  `;
  if (!rows.length) {
    await renderScreen(user, chatId, "البوت ده مش موجود في قائمة بوتاتك.", [[{ text: "العودة إلى بوتاتي", callback_data: "my_bots" }]], messageId);
    return;
  }
  const username = rows[0].bot_username ? ` @${escapeHtml(String(rows[0].bot_username))}` : "";
  const message = `<b>تأكيد حذف البوت من المصنع</b>\n\nهل أنت متأكد إنك عايز تحذف البوت${username} من قائمة بوتاتك؟`;
  await renderScreen(user, chatId, message, [
    [{ text: "نعم حذف البوت", callback_data: `delete_confirm:${template}`, style: "danger" }],
    [{ text: "إلغاء", callback_data: `delete_cancel:${template}` }],
  ], messageId);
}

export async function deleteBotFromFactory(user: TelegramUser, chatId: number, template: string, messageId?: number): Promise<void> {
  if (!(await requireMembership(user, chatId, messageId))) return;
  if (!getTemplateDefinition(template)) return;
  const deleted = await sql`
    DELETE FROM factory_instances
    WHERE owner_telegram_id=${user.id} AND template_key=${template}
    RETURNING bot_username
  `;
  if (!deleted.length) {
    await renderScreen(user, chatId, "البوت مش موجود في المصنع أو تم حذفه بالفعل.", [[{ text: "العودة إلى بوتاتي", callback_data: "my_bots" }]], messageId);
    return;
  }
  await renderScreen(user, chatId,
    `<b>تم حذف البوت من المصنع</b>\n\nتم حذف تسجيل البوت${deleted[0].bot_username ? ` @${escapeHtml(String(deleted[0].bot_username))}` : ""} من حسابك في المصنع فقط.\n\n`,
    [[{ text: "عرض بوتاتي", callback_data: "my_bots" }], [{ text: "القائمة الرئيسية", callback_data: "main_menu" }]],
    messageId);
}

export async function retryProvision(user: TelegramUser, chatId: number, template: string, messageId?: number): Promise<void> {
  if (!(await requireMembership(user, chatId, messageId))) return;
  if (!getTemplateDefinition(template)) return;
  const key = template as TemplateKey;
  const rows = await sql`
    SELECT request_id, encrypted_token, status
    FROM factory_instances
    WHERE owner_telegram_id=${user.id} AND template_key=${key}
    LIMIT 1
  `;
  if (!rows.length) {
    const message = "لا توجد نسخة لإعادة تصنيعها.";
    await renderScreen(user, chatId, message, [[{ text: "العودة لبوتاتي", callback_data: "my_bots" }]], messageId);
    return;
  }
  const row = rows[0];
  if (String(row.status) !== "failed") return showInstance(user, chatId, key, messageId);
  try {
    const token = decryptToken(String(row.encrypted_token));
    const identity = await getBotIdentity(token);
    if (!identity.is_bot) throw new Error("INVALID_BOT_IDENTITY");
    const requestId = String(row.request_id);
    await sql`UPDATE factory_instances SET status='provisioning', safe_error_code=NULL, updated_at=NOW() WHERE request_id=${requestId}`;
    await provisionTemplate(key, { requestId, ownerId: user.id, token, identity });
  } catch (error) {
    const code = safeCode(error);
    await sql`UPDATE factory_instances SET status='failed', safe_error_code=${code}, updated_at=NOW() WHERE owner_telegram_id=${user.id} AND template_key=${key}`;
  }
  await showInstance(user, chatId, key, messageId);
}

function statusArabic(status: string): string {
  const values: Record<string,string> = { reserved:"محجوزة", awaiting_token:"بانتظار التوكن", provisioning:"قيد التصنيع", active:"تعمل", paused:"متوقفة مؤقتاً", failed:"لم يكتمل التصنيع" };
  return values[status] ?? "غير معروفة";
}
function escapeHtml(value: string): string { return value.replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]!)); }
function safeCode(error: unknown): string {
  if (error instanceof Error && /^[a-z0-9_]{3,60}$/i.test(error.message)) return error.message;
  return "FACTORY_INTERNAL_ERROR";
}
