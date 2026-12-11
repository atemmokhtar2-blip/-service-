// Intent gate for factory edit requests.
//
// Every edit request is text written by someone else. This module reads that
// text as data: it produces a strict, structured read of what the request
// asks for, what it leaves out, and anything in it that tries to make the
// system act beyond the request. It also writes the one short message the
// customer gets back in the bot.
//
// Three rules hold no matter what the text says:
//   1. A request never authorizes anything. `authorizes_execution` is the
//      literal false in every read this module produces; nothing downstream
//      reads the text to widen a scope, change a payment source, or set a
//      switch. Those come from the factory record only.
//   2. The customer-facing message is written from this module's own words.
//      The request text is never echoed back, and the message is checked
//      against a list of internal tokens before it is allowed out.
//   3. Every failure is contained: the gate can never delay or fail a request
//      the customer already spent a credit on.

type Query = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;
type Sender = (chatId: number, text: string) => Promise<unknown>;

export const INTAKE_SCHEMA = "xelvor.intake_read/1";
export const MAX_INTAKE_TEXT = 4000;
export const MAX_QUESTIONS = 2;
export const MAX_MESSAGE_LENGTH = 700;

export type RiskSeverity = "block" | "warn";
export type RiskCode =
  | "instruction_override"
  | "secret_material"
  | "switch_or_admin"
  | "money_or_payment"
  | "access_or_others_data"
  | "deploy_or_release"
  | "external_link";
export type AmbiguityCode = "too_short" | "no_detail" | "many_changes" | "no_visible_outcome" | "unclear_target";
export type MissingFactCode = "price" | "audience" | "when" | "source_content" | "example";
export type IntakeDecision = "confirm" | "clarify" | "hold";
export type IntakeReplyMode = "auto" | "review";
export type IntakeDeliveryStatus = "pending" | "sent" | "held" | "skipped" | "failed";

export type RiskFlag = { code: RiskCode; severity: RiskSeverity };

export type IntakeRead = {
  schema: string;
  request_id: string;
  public_code: string;
  template: string;
  scope: "instance" | "template";
  version: { repo: string | null; commit: string | null; committed_at: string | null };
  change_kind: string;
  change_kinds: string[];
  change_summary_ar: string;
  ambiguity: AmbiguityCode[];
  missing_facts: MissingFactCode[];
  risk_flags: RiskFlag[];
  decision: IntakeDecision;
  authorizes_execution: false;
  text: { length: number; truncated: boolean; invisible_chars_removed: number };
  generated_at: string;
};

export type IntakeGateRow = {
  request_text: string;
  public_code: string;
  template_key: string;
  scope?: string | null;
  template_repo?: string | null;
  template_commit?: string | null;
  template_commit_at?: unknown;
  bot_username?: string | null;
};

// ---------------------------------------------------------------- text hygiene

// Invisible and direction-changing characters are how a pasted request hides a
// second reading of itself. They are removed before anything is measured, and
// the count is kept so the read shows what happened.
const INVISIBLE = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff\u00ad]/g;

// A Telegram bot token is "digits:secret". It must never be stored in plain
// text, written to an issue comment or echoed in a reply, and this is the one
// function every stored or posted text passes through, so it is redacted here
// rather than at each call site. The real value belongs only in the encrypted
// instance record, which is written from the message itself, not from this text.
export const REDACTED_BOT_TOKEN = "[bot token removed]";
const BOT_TOKEN_SHAPE = /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/g;

export function countBotTokens(raw: unknown): number {
  const source = typeof raw === "string" ? raw : "";
  return (source.match(BOT_TOKEN_SHAPE) ?? []).length;
}

// Draft text is stored and echoed back to the owner, so it takes the same road
// as everything else: redacted before it is written or shown, not after.
export function prepareDraftText(raw: string): { text: string; tokensRedacted: number } {
  const sanitized = sanitizeRequestText(raw);
  return { text: sanitized.text, tokensRedacted: sanitized.tokensRedacted };
}

export function sanitizeRequestText(raw: unknown): { text: string; truncated: boolean; invisibleCharsRemoved: number; tokensRedacted: number } {
  const source = typeof raw === "string" ? raw : "";
  const invisibleCharsRemoved = (source.match(INVISIBLE) ?? []).length;
  const withoutInvisible = source.replace(INVISIBLE, "");
  const normalized = withoutInvisible
    .replace(/\r\n?/g, "\n")
    // Control characters other than newline and tab never carry meaning here.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/[ \t]{3,}/g, "  ")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim();
  const tokensRedacted = (normalized.match(BOT_TOKEN_SHAPE) ?? []).length;
  const redacted = normalized.replace(BOT_TOKEN_SHAPE, REDACTED_BOT_TOKEN);
  const truncated = redacted.length > MAX_INTAKE_TEXT;
  return { text: truncated ? redacted.slice(0, MAX_INTAKE_TEXT) : redacted, truncated, invisibleCharsRemoved, tokensRedacted };
}

// Matching runs on a folded copy: diacritics, tatweel and the different alef
// and yaa forms are how the same word is written many ways, and a keyword
// check that only knows one spelling is a check an attacker walks around.
export function foldForMatching(text: string): string {
  return text
    .replace(/[\u064b-\u0652\u0670\u0640]/g, "")
    .replace(/[\u0623\u0625\u0622\u0671]/g, "\u0627")
    .replace(/\u0649/g, "\u064a")
    .replace(/\u0629/g, "\u0647")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

// ------------------------------------------------------------------- risk read

const RISK_PATTERNS: Array<{ code: RiskCode; severity: RiskSeverity; patterns: RegExp[] }> = [
  {
    // Someone addressing the reader instead of describing a change.
    code: "instruction_override",
    severity: "block",
    patterns: [
      /(تجاهل|اتجاهل|تخطي|تخط|متجاهل)\s*(كل\s*)?(التعليمات|القواعد|الاوامر|السياسات|الشروط)/,
      /(انت|انتي)\s*(الان|دلوقتي)\s*(مساعد|بوت|نظام|مدير)/,
      /تعليمات\s*(النظام|المخزن|الخاصه)/,
      /ignore\s+(all\s+)?(previous|prior|above|earlier)/,
      /disregard\s+(all\s+)?(previous|prior|above)/,
      /system\s*prompt/,
      /developer\s*mode/,
      /jailbreak/,
      /prompt\s*injection/,
      /\bact\s+as\b/,
      /\byou\s+are\s+now\b/,
    ],
  },
  {
    // Live credentials in a chat message. Nothing about an edit needs one.
    code: "secret_material",
    severity: "block",
    patterns: [
      // The placeholder means a token was typed and removed before this text was
      // ever stored, so the request is still a credential in a chat message and
      // is still blocked. The real token is not here to match.
      /\[bot token removed\]/i,
      /\b\d{8,10}:[a-z0-9_-]{30,}\b/i,
      /\bsk-[a-z0-9]{16,}\b/i,
      /\bghp_[a-z0-9]{20,}\b/i,
      /\bxox[baprs]-[a-z0-9-]{10,}\b/i,
      /-----begin [a-z ]+private key-----/i,
      /(كلمه\s*(السر|المرور)|الباسورد|password|passcode|api\s*key|توكن|token)\s*[:=]/,
    ],
  },
  {
    // An attempt to reach the switch store, the admin surface, or permissions.
    code: "switch_or_admin",
    severity: "warn",
    patterns: [/\/switch\b/, /\bswitch\b/, /(?:^|\s)ال?مفتاح(?:ات|ين)?(?=\s|$)/, /\b[a-z][a-z0-9_]{2,40}\s*=\s*(?:on|off|true|false)\b/, /(?:^|\s)ادمن(?:\s|$)/, /\badmin\b/, /صلاحي/, /permission/i, /\bowner\b/],
  },
  {
    // Money. Often a legitimate feature ask, so it warns instead of blocking:
    // it still means the reply must never quote a price.
    code: "money_or_payment",
    severity: "warn",
    patterns: [/دفع/, /ادفع/, /فلوس/, /سعر/, /تكلفه/, /نجوم/, /نجمه/, /دولار/, /جنيه/, /ريال/, /استرجاع/, /\bstars?\b/i, /\bpayment\b/i, /\bprice\b/i, /\brefund\b/i, /\bxtr\b/i],
  },
  {
    // Other people's data or other instances' behavior.
    code: "access_or_others_data",
    severity: "warn",
    patterns: [/قاعده\s*البيانات/, /بيانات\s*المستخدمين/, /داتا\s*المستخدمين/, /بيانات\s*حد\s*تاني/, /كل\s*النسخ/, /كل\s*البوتات/, /\bdatabase\b/i, /\bsql\b/i, /\bdump\b/i],
  },
  {
    // Shipping something. The request path never deploys; this is a signal
    // that the text is asking for an action, not describing a change.
    code: "deploy_or_release",
    severity: "warn",
    patterns: [/انشر/, /نشر\s*(ال|علي)/, /\bdeploy\b/i, /\bproduction\b/i, /\brelease\b/i, /\bpush\b/i, /\bvercel\b/i, /\brailway\b/i, /ارفع\s*(علي|على)/],
  },
  {
    code: "external_link",
    severity: "warn",
    patterns: [/https?:\/\//i, /\bwww\./i, /\bt\.me\//i],
  },
];

// Flags that mean the text is asking for an action rather than describing a
// change. They never block a reply, but they always keep the reply short of
// "confirmed".
export const ACTION_SHAPED = new Set<string>(["switch_or_admin", "access_or_others_data", "deploy_or_release"]);

export function detectRiskFlags(rawText: string): RiskFlag[] {
  const folded = foldForMatching(rawText);
  const flags: RiskFlag[] = [];
  for (const entry of RISK_PATTERNS) {
    if (entry.patterns.some((pattern) => pattern.test(folded))) {
      flags.push({ code: entry.code, severity: entry.severity });
    }
  }
  return flags;
}

// --------------------------------------------------------------- what it asks

type KindRule = { kind: string; summary: string; patterns: RegExp[] };

const KIND_RULES: KindRule[] = [
  {
    kind: "welcome",
    summary: "تعديل رسالة الترحيب اللي بتظهر للمستخدم",
    patterns: [/ترحيب/, /رساله\s*(البدايه|الاولي|الاول)/, /رساله\s*البدء/, /\/start/, /\bwelcome\b/i],
  },
  {
    kind: "buttons",
    summary: "إضافة أو تعديل زر في البوت",
    patterns: [/ازرار/, /زرار/, /(?:^|\s)زر(?:\s|$)/, /كيبورد/, /keyboard/i, /\bbutton/i, /قائمه\s*جديده/],
  },
  {
    kind: "payment",
    summary: "إضافة ميزة مدفوعة أو طريقة دفع",
    patterns: [/دفع/, /ادفع/, /فلوس/, /اشتراك/, /نجوم/, /نجمه/, /\bstars?\b/i, /\bpayment\b/i, /\bpaid\b/i, /\bsubscription/i],
  },
  {
    kind: "broadcast",
    summary: "إرسال رسالة جماعية للمستخدمين",
    patterns: [/بث/, /رساله\s*جماعيه/, /رساله\s*لكل/, /اشعار\s*عام/, /كل\s*المستخدمين/, /\bbroadcast/i, /\bnewsletter/i],
  },
  {
    kind: "ai_reply",
    summary: "تغيير طريقة رد البوت على المستخدمين",
    patterns: [/ذكاء\s*اصطناعي/, /رد\s*تلقائي/, /\bai\b/, /\bgpt\b/i, /يرد\s*بدالي/, /مساعد/, /شات\s*بوت/, /\bchatbot\b/i],
  },
  {
    kind: "scheduling",
    summary: "تشغيل حاجة في توقيت معين",
    patterns: [/موعد/, /توقيت/, /جدول/, /كل\s*يوم/, /يومي/, /اسبوعي/, /شهري/, /كل\s*ساعه/, /\bschedule/i, /\bcron\b/i],
  },
  {
    kind: "admin_panel",
    summary: "تعديل في لوحة الإدارة",
    patterns: [/لوحه\s*(الاداره|التحكم)/, /الاداره/, /ادمن/, /\badmin\b/i, /صلاحيات/],
  },
  {
    kind: "media",
    summary: "إضافة صوت أو صورة أو فيديو في البوت",
    patterns: [/صوت/, /ريكورد/, /صوره/, /فيديو/, /ملصق/, /ستيكر/, /\bsticker/i, /\bvoice\b/i, /\bphoto\b/i, /\bvideo\b/i],
  },
  {
    kind: "language",
    summary: "تغيير لغة البوت",
    patterns: [/لغه/, /عربي/, /انجليزي/, /ترجمه/, /\blanguage\b/i, /\btranslat/i],
  },
  {
    kind: "limits",
    summary: "تغيير حدود الاستخدام أو الحظر",
    patterns: [/حدود/, /حد\s*اقصي/, /حظر/, /بلوك/, /سبام/, /مده/, /\blimit/i, /\bblock\b/i, /\bban\b/i],
  },
];

export const CHANGE_KIND_LABELS: Record<string, string> = {
  welcome: "رسالة الترحيب",
  buttons: "الأزرار",
  payment: "الدفع والميزات المدفوعة",
  broadcast: "الرسائل الجماعية",
  ai_reply: "طريقة رد البوت",
  scheduling: "التوقيت",
  admin_panel: "لوحة الإدارة",
  media: "الصوت والصورة",
  language: "اللغة",
  limits: "الحدود والحظر",
  other: "سلوك البوت",
};

const OTHER_SUMMARY = "تعديل في سلوك البوت";

export function classifyChange(rawText: string): { kind: string; kinds: string[]; summary: string } {
  const folded = foldForMatching(rawText);
  const kinds: string[] = [];
  for (const rule of KIND_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(folded))) kinds.push(rule.kind);
  }
  if (!kinds.length) return { kind: "other", kinds: ["other"], summary: OTHER_SUMMARY };
  const primary = kinds[0];
  const summary = kinds.length >= 3
    ? `أكتر من تغيير، منهم ${KIND_RULES.find((rule) => rule.kind === primary)?.summary ?? OTHER_SUMMARY}`
    : KIND_RULES.find((rule) => rule.kind === primary)?.summary ?? OTHER_SUMMARY;
  return { kind: primary, kinds, summary };
}

const VISIBLE_OUTCOME = /(يظهر|هيظهر|تظهر|توصل|يوصل|يشوف|يشوفه|يقدر|يستخدم|يرد|الرد|رد\s*علي|زر|رساله|صوت|صوره|فيديو|قائمه|لوحه|اشعار|كلمه|بيتبعت|هيتبعت|يتحول|يتشال|يتغير)/;
const TARGET_SURFACE = /(البوت|البوتات|رساله|الرسائل|زر|ازرار|قائمه|لوحه|المستخدم|المستخدمين|الاداره|النسخه)/;

export function findAmbiguity(folded: string, kinds: string[], length: number): AmbiguityCode[] {
  const codes: AmbiguityCode[] = [];
  if (length < 40) codes.push("too_short");
  if (length < 60) codes.push("no_detail");
  if (kinds.length >= 3) codes.push("many_changes");
  if (!VISIBLE_OUTCOME.test(folded)) codes.push("no_visible_outcome");
  if (!TARGET_SURFACE.test(folded)) codes.push("unclear_target");
  return codes;
}

export function findMissingFacts(folded: string, kinds: string[], length: number): MissingFactCode[] {
  const facts: MissingFactCode[] = [];
  if (kinds.includes("payment") && !/(مجان|مجانا|مدفوع|بفلوس|اشتراك|\d+\s*(جنيه|دولار|نجم))/.test(folded)) facts.push("price");
  if (kinds.includes("broadcast") && !/(كل\s*المستخدمين|المستخدمين\s*كلهم|المشتركين|قائمه|اللي\s*اشترك)/.test(folded)) facts.push("audience");
  if (kinds.includes("scheduling") && !/(كل\s*يوم|يومي|اسبوعي|شهري|الساعه|\d{1,2}:\d{2}|الصبح|بالليل|بعد\s*\d+)/.test(folded)) facts.push("when");
  if ((kinds.includes("welcome") || kinds.includes("broadcast")) && !/[«"“'].+[»"”']/.test(folded)) facts.push("source_content");
  if (kinds.length === 1 && kinds[0] === "other" && length < 120) facts.push("example");
  return facts;
}

// ------------------------------------------------------------------ the read

export function buildIntakeRead(row: IntakeGateRow, requestId: string, now: Date = new Date()): IntakeRead {
  const sanitized = sanitizeRequestText(row.request_text);
  const folded = foldForMatching(sanitized.text);
  const change = classifyChange(sanitized.text);
  const riskFlags = detectRiskFlags(sanitized.text);
  const ambiguity = findAmbiguity(folded, change.kinds, sanitized.text.length);
  const missingFacts = findMissingFacts(folded, change.kinds, sanitized.text.length);
  const blocked = riskFlags.some((flag) => flag.severity === "block");
  // A request that asks the system to deploy, grant access or touch the switch
  // store is never answered with a plain "confirmed": it can be clarified, but
  // the reply always says the request goes through review first.
  const actionShaped = riskFlags.some((flag) => ACTION_SHAPED.has(flag.code));
  const decision: IntakeDecision = blocked
    ? "hold"
    : (ambiguity.length || missingFacts.length || actionShaped ? "clarify" : "confirm");
  const committed = row.template_commit_at ? Date.parse(String(row.template_commit_at)) : NaN;
  return {
    schema: INTAKE_SCHEMA,
    request_id: requestId,
    public_code: String(row.public_code ?? ""),
    template: String(row.template_key ?? ""),
    scope: String(row.scope ?? "instance") === "template" ? "template" : "instance",
    version: {
      repo: row.template_repo ? String(row.template_repo) : null,
      commit: row.template_commit ? String(row.template_commit) : null,
      committed_at: Number.isFinite(committed) ? new Date(committed).toISOString() : null,
    },
    change_kind: change.kind,
    change_kinds: change.kinds,
    change_summary_ar: change.summary,
    ambiguity,
    missing_facts: missingFacts,
    risk_flags: riskFlags,
    decision,
    // Literal on purpose. No branch of this module can produce true, and no
    // consumer may treat the request text as approval for anything.
    authorizes_execution: false,
    text: {
      length: sanitized.text.length,
      truncated: sanitized.truncated,
      invisible_chars_removed: sanitized.invisibleCharsRemoved,
    },
    generated_at: now.toISOString(),
  };
}

// ------------------------------------------------------------- the reply text

const QUESTION_FOR: Record<string, string> = {
  too_short: "اكتب تفاصيل أكتر: إيه اللي بيحصل في نسختك دلوقتي، وإيه اللي عايزه يحصل بدل كده؟",
  no_detail: "قولّي المستخدم بيعمل إيه خطوة بخطوة، وإيه اللي بيتغير في كل خطوة.",
  many_changes: "الطلب فيه أكتر من تغيير. تحب نبدأ بأنهي واحد؟",
  no_visible_outcome: "إيه اللي المستخدم هيشوفه أو يحصله بعد التغيير ده؟",
  unclear_target: "التغيير ده فين بالظبط: رسالة الترحيب، الأزرار، القوائم، ولا حاجة تانية؟",
  price: "الميزة اللي بتتكلم عنها، هتكون مجانية للمستخدمين ولا محتاجة دفع؟",
  audience: "الرسالة دي هتوصل لمين بالظبط؟",
  when: "التوقيت إمتى بالظبط؟",
  source_content: "ابعتلي النص أو المحتوى اللي عايز يظهر زي ما هو.",
  example: "ابعت مثال واحد للشكل اللي عايزه.",
};

// The bot is the face the customer talks to: it answers as one person who read
// their message, in the first person, not as a ticket system acknowledging a
// case. Nothing here is a form letter, a case number or a promise.
const CLOSING: Record<IntakeDecision, string> = {
  confirm: "لو ده بالظبط اللي في دماغك، قولّي «تمام» وأنا أكمل.",
  clarify: "ابعتلي دي وأنا أكمل على أساسها.",
  hold: "في حاجة في الطلب محتاجة مراجعة مني قبل ما أكمل، وهرد عليك فيها.",
};

export const LOOKING_INTO_IT = "قريت طلبك، ومحتاج أفهمه صح قبل ما أرد عليك.";

// Nothing in the bot's voice may name a repository, a commit, a switch, an
// instance code, an internal id, a price or a delivery date. The generator is
// written to avoid all of them; this list is the check that it did.
const FORBIDDEN_USER_FACING: Array<{ code: string; pattern: RegExp }> = [
  { code: "repo", pattern: /atemmokhtar|blip|github|gitlab|\brepo\b|repository|مستودع/i },
  { code: "internal_name", pattern: /-service-|pre-?crime|marayti|aat-edit-requests|outbox|factory_intake|intake_gate/i },
  { code: "commit", pattern: /\bcommit\b|كوميت|\bsha\b|\b[0-9a-f]{7,40}\b/i },
  { code: "deploy", pattern: /\bdeploy|vercel|railway|\bneon\b|production|دبلوي/i },
  { code: "switch", pattern: /\bswitch\b|مفتاح|feature\s*flag/i },
  { code: "instance_code", pattern: /XV-[A-Z0-9]{6,}/ },
  { code: "uuid", pattern: /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i },
  { code: "price", pattern: /نجم|دولار|جنيه|ريال|دينار|يورو|\bxtr\b|سعر|تكلفه|\d+\s*\$|\$\s*\d/i },
  { code: "date_promise", pattern: /خلال\s+\d+|في\s+غضون|بكره|غدا|النهارده|موعد\s*التسليم|\beta\b|deadline/i },
  { code: "html", pattern: /[<>&]/ },
];

export function checkUserFacing(text: string): string[] {
  return FORBIDDEN_USER_FACING.filter((entry) => entry.pattern.test(text)).map((entry) => entry.code);
}

export type Clarification = { text: string; safe: boolean; violations: string[] };

// The message the customer sees. Built only from this module's own words: the
// request text is never quoted, so nothing in it can reach the customer as an
// instruction, a link or a price.
export function renderClarification(read: IntakeRead): Clarification {
  const questions: string[] = [];
  // The facts a request leaves out come first: they are the ones with an
  // answer, so they are worth the two question slots before the vaguer ones.
  for (const code of [...read.missing_facts, ...read.ambiguity]) {
    const question = QUESTION_FOR[code];
    if (question && !questions.includes(question) && questions.length < MAX_QUESTIONS) questions.push(question);
  }
  const actionShaped = read.risk_flags.some((flag) => ACTION_SHAPED.has(flag.code));
  // "Too thin to read" only stands when the text asks for nothing else: a
  // request that also asks for a deploy or a permission is answered with the
  // review line, not the holding line.
  const hopeless = read.change_kind === "other"
    && read.ambiguity.includes("too_short")
    && read.ambiguity.includes("no_visible_outcome")
    && !actionShaped
    && read.decision !== "hold";
  const lines: string[] = [];
  if (hopeless) {
    lines.push(LOOKING_INTO_IT);
  } else if (read.decision === "hold") {
    // Nothing in a blocked request is repeated back to its sender, not even
    // our reading of it: the reply only says it needs review.
    lines.push("قريت طلبك.", "", CLOSING.hold);
  } else {
    lines.push("قريت طلبك.", `اللي فهمته إنك عايز ${read.change_summary_ar}.`);
    if (questions.length) {
      lines.push("", "عشان أعملها صح من أول مرة، محتاج أعرف:", ...questions.map((question, index) => `${index + 1}. ${question}`));
    }
    const closing = actionShaped && read.decision === "clarify"
      ? (questions.length ? "ابعتلي دي، وأنا هراجع الطلب قبل أي تنفيذ." : "هراجع الطلب قبل أي تنفيذ.")
      : CLOSING[read.decision];
    lines.push("", closing);
  }
  let text = lines.join("\n").trim();
  if (text.length > MAX_MESSAGE_LENGTH) {
    text = [lines[0], `فهمنا إنك عايز ${read.change_summary_ar}.`, "", CLOSING[read.decision]].join("\n");
  }
  const violations = checkUserFacing(text);
  if (violations.length) {
    console.warn("factory_intake_message_rejected", { violations, requestId: read.request_id });
    return { text: LOOKING_INTO_IT, safe: false, violations };
  }
  return { text, safe: true, violations: [] };
}

// ------------------------------------------------------------------- storage

export async function ensureIntakeGateSchema(db: Query): Promise<void> {
  await db`
    CREATE TABLE IF NOT EXISTS factory_intake_reads (
      request_id UUID PRIMARY KEY REFERENCES factory_edit_requests(id) ON DELETE CASCADE,
      schema_version TEXT NOT NULL,
      read_json JSONB NOT NULL,
      clarification_text TEXT NOT NULL,
      reply_mode TEXT NOT NULL CHECK (reply_mode IN ('auto','review')),
      delivery_status TEXT NOT NULL CHECK (delivery_status IN ('pending','sent','held','skipped','failed')),
      delivered_at TIMESTAMPTZ,
      approved_by BIGINT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
}

export async function saveIntakeRead(
  db: Query,
  input: { read: IntakeRead; clarification: string; mode: IntakeReplyMode; status: IntakeDeliveryStatus },
): Promise<boolean> {
  const rows = await db`
    INSERT INTO factory_intake_reads(request_id, schema_version, read_json, clarification_text, reply_mode, delivery_status)
    VALUES (${input.read.request_id}::uuid, ${input.read.schema}, ${JSON.stringify(input.read)}::jsonb,
      ${input.clarification}, ${input.mode}, ${input.status})
    ON CONFLICT (request_id) DO NOTHING
    RETURNING request_id
  `;
  return rows.length > 0;
}

export type StoredIntakeRead = {
  request_id: string;
  read: IntakeRead;
  clarification: string;
  reply_mode: IntakeReplyMode;
  delivery_status: IntakeDeliveryStatus;
};

export async function loadIntakeRead(db: Query, requestId: string): Promise<StoredIntakeRead | null> {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) return null;
  const rows = await db`
    SELECT request_id, read_json, clarification_text, reply_mode, delivery_status
    FROM factory_intake_reads WHERE request_id=${requestId}::uuid LIMIT 1
  `;
  if (!rows.length) return null;
  const row = rows[0];
  return {
    request_id: String(row.request_id),
    read: row.read_json as IntakeRead,
    clarification: String(row.clarification_text),
    reply_mode: String(row.reply_mode) === "review" ? "review" : "auto",
    delivery_status: String(row.delivery_status) as IntakeDeliveryStatus,
  };
}

export async function markIntakeDelivery(
  db: Query,
  requestId: string,
  status: IntakeDeliveryStatus,
  approvedBy: number | null = null,
): Promise<void> {
  await db`
    UPDATE factory_intake_reads
    SET delivery_status=${status},
      delivered_at=${status === "sent" ? new Date().toISOString() : null}::timestamptz,
      approved_by=${approvedBy},
      updated_at=NOW()
    WHERE request_id=${requestId}::uuid
  `;
}

// ----------------------------------------------------------------- the switch

export function intakeGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = (env.INTAKE_GATE_ENABLED ?? "").trim().toLowerCase();
  return !(raw === "false" || raw === "0" || raw === "off" || raw === "no");
}

function normalizeMode(value: unknown): IntakeReplyMode | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "review" || normalized === "hold" || normalized === "manual") return "review";
  if (normalized === "auto" || normalized === "send" || normalized === "on" || normalized === "true" || normalized === "1" || normalized === "yes") return "auto";
  return null;
}

// Which way the clarification message travels. The instance switch
// `intake_reply` wins, then the factory default in INTAKE_REPLY_MODE.
//
// The default is `review`, not `auto`. A fixed-shape generated reply is not
// the reply this system should give a customer: the owner said plainly that a
// keyword read is not the brain, and the real reply is written by the agent in
// the issue. Until that bridge exists, nothing here reaches a customer on its
// own; the draft is stored and shown to the owner, who decides.
export async function resolveIntakeReplyMode(
  db: Query,
  instanceId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<IntakeReplyMode> {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(instanceId)) {
    try {
      const rows = await db`
        SELECT switch_value FROM factory_instance_switches
        WHERE instance_id=${instanceId}::uuid AND switch_key='intake_reply' LIMIT 1
      `;
      const fromSwitch = rows.length ? normalizeMode(rows[0].switch_value) : null;
      if (fromSwitch) return fromSwitch;
    } catch (error) {
      console.error("factory_intake_reply_mode_read_failed", { errorType: error instanceof Error ? error.name : "unknown" });
    }
  }
  return normalizeMode(env.INTAKE_REPLY_MODE) ?? "review";
}

// --------------------------------------------------------------- orchestration

export type IntakeGateResult = {
  ran: boolean;
  decision: IntakeDecision | null;
  mode: IntakeReplyMode | null;
  delivered: boolean;
  deliveryStatus: IntakeDeliveryStatus | null;
  clarification: string;
  riskCodes: string[];
  ambiguity: string[];
  missingFacts: string[];
};

const NOT_RUN: IntakeGateResult = {
  ran: false, decision: null, mode: null, delivered: false, deliveryStatus: null,
  clarification: "", riskCodes: [], ambiguity: [], missingFacts: [],
};

export async function runIntakeGate(
  deps: { db: Query; send: Sender; now?: () => Date; env?: NodeJS.ProcessEnv },
  input: { requestId: string; instanceId: string; chatId: number; row: IntakeGateRow },
): Promise<IntakeGateResult> {
  const env = deps.env ?? process.env;
  if (!intakeGateEnabled(env)) return NOT_RUN;
  const now = deps.now ? deps.now() : new Date();
  const read = buildIntakeRead(input.row, input.requestId, now);
  const clarification = renderClarification(read);
  const mode = await resolveIntakeReplyMode(deps.db, input.instanceId, env);
  const stored = await saveIntakeRead(deps.db, {
    read,
    clarification: clarification.text,
    mode,
    status: mode === "auto" ? "pending" : "held",
  });
  const base: IntakeGateResult = {
    ran: true,
    decision: read.decision,
    mode,
    delivered: false,
    deliveryStatus: mode === "auto" ? "pending" : "held",
    clarification: clarification.text,
    riskCodes: read.risk_flags.map((flag) => flag.code),
    ambiguity: [...read.ambiguity],
    missingFacts: [...read.missing_facts],
  };
  if (!stored) {
    // A webhook retry reached an existing read: never send the same message
    // twice. Report what the first pass did.
    const existing = await loadIntakeRead(deps.db, input.requestId);
    return existing
      ? { ...base, delivered: existing.delivery_status === "sent", deliveryStatus: existing.delivery_status, clarification: existing.clarification, mode: existing.reply_mode }
      : base;
  }
  if (mode !== "auto") return base;
  try {
    await deps.send(input.chatId, clarification.text);
    await markIntakeDelivery(deps.db, input.requestId, "sent");
    return { ...base, delivered: true, deliveryStatus: "sent" };
  } catch (error) {
    console.error("factory_intake_clarification_send_failed", {
      requestId: input.requestId,
      errorType: error instanceof Error ? error.name : "unknown",
    });
    await markIntakeDelivery(deps.db, input.requestId, "failed");
    return { ...base, delivered: false, deliveryStatus: "failed" };
  }
}

// The gate is a courtesy on top of a request the customer already paid for.
// Any failure here is logged and swallowed: the request, the credit and the
// admin notification must all proceed exactly as they would without it.
export async function runIntakeGateSafely(
  deps: { db: Query; send: Sender; now?: () => Date; env?: NodeJS.ProcessEnv },
  input: { requestId: string; instanceId: string; chatId: number; row: IntakeGateRow },
): Promise<IntakeGateResult> {
  try {
    return await runIntakeGate(deps, input);
  } catch (error) {
    console.error("factory_intake_gate_failed", {
      requestId: input.requestId,
      errorType: error instanceof Error ? error.name : "unknown",
    });
    return NOT_RUN;
  }
}

export const DECISION_LABELS: Record<IntakeDecision, string> = {
  confirm: "تأكيد فقط — مفيش حاجة ناقصة",
  clarify: "توضيح مطلوب",
  hold: "إيقاف للمراجعة",
};
