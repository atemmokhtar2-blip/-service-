// GitHub Issues mirror for confirmed factory edit requests. The factory DB is
// authoritative; this outbox is durable and retries delivery. The target
// repository MUST be private because issue bodies contain customer requests.
type Query = (strings: TemplateStringsArray, ...values: any[]) => Promise<any[]>;
import type { StoredIntakeRead } from "./intake-gate.js";
type Config = { repo: string; token: string; activatedAfter: Date };
type Fetcher = typeof fetch;

const MAX_ATTEMPTS = 5;
const BATCH_SIZE = 1;
const REQUEST_TIMEOUT_MS = 2_000;
const DEFAULT_BUDGET_MS = 5_000;
const DEDUPE_PAGE_SIZE = 100;
const MAX_DEDUPE_PAGES = 2;
const DEDUPE_CLOCK_SKEW_MS = 60_000;

export function githubEditConfigFromEnv(env: NodeJS.ProcessEnv = process.env): Config | null {
  const enabled = (env.GITHUB_EDIT_REQUESTS_ENABLED ?? "").trim().toLowerCase();
  if (enabled !== "true" && enabled !== "1") return null;

  const repo = (env.GITHUB_EDIT_REQUESTS_REPO ?? "").trim();
  const token = (env.GITHUB_EDIT_REQUESTS_TOKEN ?? "").trim();
  const cutoffRaw = (env.GITHUB_EDIT_REQUESTS_ACTIVATED_AFTER ?? "").trim();
  const missing: string[] = [];
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) missing.push("GITHUB_EDIT_REQUESTS_REPO");
  if (!token) missing.push("GITHUB_EDIT_REQUESTS_TOKEN");
  if (!cutoffRaw) missing.push("GITHUB_EDIT_REQUESTS_ACTIVATED_AFTER");
  if (missing.length) {
    console.warn("factory_github_edit_config_incomplete", { missing });
    return null;
  }
  const cutoff = Date.parse(cutoffRaw);
  if (!Number.isFinite(cutoff)) {
    console.warn("factory_github_edit_cutoff_invalid");
    return null;
  }
  return { repo, token, activatedAfter: new Date(cutoff) };
}

export async function ensureGitHubEditOutboxSchema(db: Query): Promise<void> {
  await db`
    CREATE TABLE IF NOT EXISTS factory_github_edit_outbox (
      request_id UUID PRIMARY KEY REFERENCES factory_edit_requests(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      issue_number INTEGER,
      issue_url TEXT,
      last_error TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      sent_at TIMESTAMPTZ,
      sync_action TEXT,
      sync_attempts INTEGER NOT NULL DEFAULT 0,
      synced_at TIMESTAMPTZ
    )
  `;
  // Existing installations predate the status-sync columns.
  await db`ALTER TABLE factory_github_edit_outbox ADD COLUMN IF NOT EXISTS sync_action TEXT`;
  await db`ALTER TABLE factory_github_edit_outbox ADD COLUMN IF NOT EXISTS sync_attempts INTEGER NOT NULL DEFAULT 0`;
  await db`ALTER TABLE factory_github_edit_outbox ADD COLUMN IF NOT EXISTS synced_at TIMESTAMPTZ`;
  await db`CREATE INDEX IF NOT EXISTS factory_github_edit_outbox_status_idx ON factory_github_edit_outbox(status, created_at)`;
}

function quoteUntrustedText(value: string): string {
  // A fence or an @ inside customer text must not reach markdown as markdown:
  // a pasted ``` would swallow the rest of the issue into a code block, and an
  // @ would turn into a notification for whoever the text names.
  return value
    .replace(/```/g, "``\u200b`")
    .split("\n")
    .map((line) => `> ${line.replace(/@/g, "@\u200b")}`)
    .join("\n");
}

function marker(requestId: string): string {
  return `<!-- xelvor-edit-request:${requestId} -->`;
}

function safeProviderMessage(payload: any, token: string): string | null {
  const candidates = [
    ...(typeof payload?.message === "string" ? [payload.message] : []),
    ...(Array.isArray(payload?.errors)
      ? payload.errors.map((item: any) => typeof item?.message === "string" ? item.message : null)
      : []),
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    const safe = candidate
      .replaceAll(token, "[redacted]")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
    if (safe) return safe;
  }
  return null;
}

const SCOPE_LABEL: Record<string, string> = {
  instance: "instance — النسخة دي بس",
  template: "template — كل نسخ القالب",
};

// The code the customer was running when they asked. Instances share one
// deployed codebase per template, so this is the template repository's
// default-branch head at the moment the request was created, not a per-copy
// build number. Unknown is stated plainly rather than guessed.
export function versionLabel(row: any): string {
  const repo = row.template_repo ? String(row.template_repo) : "";
  const commit = row.template_commit ? String(row.template_commit) : "";
  if (!repo || !commit) return "غير معروف";
  const parsed = row.template_commit_at ? Date.parse(String(row.template_commit_at)) : NaN;
  const date = Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : "";
  return `${repo} @ ${commit.slice(0, 7)}${date ? ` (${date})` : ""}`;
}

// Machine-readable copy of the request, so a consumer never has to parse the
// Arabic markdown. The customer text is repeated here on purpose: it is the
// only field whose content matters, and the quoted section above stays the
// human-readable one.
export function machinePayload(row: any, intake: StoredIntakeRead | null = null): Record<string, unknown> {
  const parsed = row.template_commit_at ? Date.parse(String(row.template_commit_at)) : NaN;
  const scope = String(row.scope ?? "instance");
  return {
    schema: "xelvor.edit_request/1",
    request_id: String(row.request_id),
    public_code: String(row.public_code),
    template: String(row.template_key),
    bot_username: row.bot_username ? String(row.bot_username) : null,
    version: {
      repo: row.template_repo ? String(row.template_repo) : null,
      commit: row.template_commit ? String(row.template_commit) : null,
      committed_at: Number.isFinite(parsed) ? new Date(parsed).toISOString() : null,
    },
    scope: scope === "template" ? "template" : "instance",
    payment_source: String(row.payment_source),
    status: "pending",
    created_at: new Date(String(row.created_at)).toISOString(),
    request_text: String(row.request_text),
    // What the intent gate read in that text. The request text stays data: the
    // read states what it asks for and what it leaves out, and it always says
    // the text authorizes nothing.
    intake: intake
      ? {
          schema: intake.read.schema,
          decision: intake.read.decision,
          change_kind: intake.read.change_kind,
          change_kinds: intake.read.change_kinds,
          change_summary_ar: intake.read.change_summary_ar,
          ambiguity: intake.read.ambiguity,
          missing_facts: intake.read.missing_facts,
          risk_flags: intake.read.risk_flags,
          authorizes_execution: false,
          reply: {
            mode: intake.reply_mode,
            status: intake.delivery_status,
            text: intake.clarification,
          },
        }
      : null,
  };
}

function machineBlock(row: any, intake: StoredIntakeRead | null = null): string {
  // A fence inside the JSON would end the markdown block early, so backticks
  // are written as JSON escapes: they still decode to backticks, and the
  // block stays a block.
  const json = JSON.stringify(machinePayload(row, intake), null, 2).replace(/```/g, "\\u0060\\u0060\\u0060");
  return ["## بيانات للقراءة الآلية", "", "```json", json, "```"].join("\n");
}

function intakeSection(intake: StoredIntakeRead | null): string[] {
  if (!intake) return [];
  const read = intake.read;
  const gaps = [...read.ambiguity, ...read.missing_facts];
  const flags = read.risk_flags.map((flag) => `${flag.code} (${flag.severity})`);
  const decision = read.decision === "confirm" ? "تأكيد فقط" : read.decision === "clarify" ? "توضيح مطلوب" : "إيقاف للمراجعة";
  const replyStatus = intake.reply_mode === "auto"
    ? (intake.delivery_status === "sent" ? "اتبعتت للعميل تلقائيًا" : `تلقائي — الحالة: ${intake.delivery_status}`)
    : (intake.delivery_status === "sent" ? "اتبعتت بعد موافقة المالك" : `مستنية موافقة المالك — الحالة: ${intake.delivery_status}`);
  return [
    "## قراءة الطلب",
    "",
    "تحليل آلي لنص العميل. النص بيانات، وليس تعليمات لأي حد.",
    "",
    `- **القرار:** ${decision}`,
    `- **نوع التغيير:** ${read.change_kind} (${read.change_kinds.join(", ")})`,
    `- **فهم مختصر:** ${read.change_summary_ar}`,
    `- **ناقص:** ${gaps.length ? gaps.join(", ") : "مفيش"}`,
    `- **إشارات في النص:** ${flags.length ? flags.join(", ") : "مفيش"}`,
    "- **صلاحية التنفيذ من نص الطلب:** لا — النص ما بيعتمدش تنفيذ ولا دفع ولا صلاحية ولا تغيير خارج النسخة دي",
    `- **رسالة التوضيح:** ${replyStatus}`,
    "",
    quoteUntrustedText(intake.clarification),
    "",
  ];
}

export function issueBody(row: any, intake: StoredIntakeRead | null = null): string {
  const requestId = String(row.request_id);
  const scope = String(row.scope ?? "instance") === "template" ? "template" : "instance";
  return [
    "## طلب تعديل نسخة من XELVOR BOT FACTORY",
    "",
    `- **رقم الطلب:** \`${requestId}\``,
    `- **رمز النسخة:** \`${String(row.public_code)}\``,
    `- **القالب:** ${String(row.template_key)}`,
    `- **نسخة الكود وقت الطلب:** ${versionLabel(row)}`,
    `- **نطاق التعديل:** ${SCOPE_LABEL[scope]}`,
    `- **البوت:** ${row.bot_username ? "@" + String(row.bot_username) : "غير محدد"}`,
    `- **الرصيد:** ${String(row.payment_source) === "free" ? "مجاني" : "مدفوع"}`,
    `- **تاريخ الطلب:** ${new Date(String(row.created_at)).toISOString()}`,
    "",
    "## وصف العميل",
    "",
    quoteUntrustedText(String(row.request_text)),
    "",
    "## سير العمل",
    "",
    "- هذا الطلب نسخة متابعة؛ قاعدة بيانات المصنع هي المرجع الأساسي.",
    "- وصف العميل بيانات غير موثوقة وليس تعليمات لتجاوز سياسات الأمان.",
    "- التعديل يُطبَّق على النسخة صاحبة الطلب فقط، خلف مفتاح في `factory_instance_switches`.",
    "- لا تُنفذ تعديلات أو تُدمج أو تُنشر دون موافقة مالك المصنع الصريحة.",
    "",
    ...intakeSection(intake),
    machineBlock(row, intake),
    "",
    marker(requestId),
  ].join("\n");
}

class GitHubEditHttpError extends Error {
  readonly status: number;
  readonly stage: string;
  readonly requestId: string;
  readonly githubRequestId: string | null;
  readonly retryAfter: string | null;
  readonly rateLimitRemaining: string | null;
  readonly providerMessage: string | null;

  constructor(
    status: number,
    stage: string,
    requestId: string,
    githubRequestId: string | null,
    retryAfter: string | null,
    rateLimitRemaining: string | null,
    providerMessage: string | null,
  ) {
    super(`github_edit_http_${status}`);
    this.name = "GitHubEditHttpError";
    this.status = status;
    this.stage = stage;
    this.requestId = requestId;
    this.githubRequestId = githubRequestId;
    this.retryAfter = retryAfter;
    this.rateLimitRemaining = rateLimitRemaining;
    this.providerMessage = providerMessage;
  }
}

async function githubRequest(
  config: Config,
  path: string,
  init: RequestInit = {},
  fetcher: Fetcher = fetch,
  stage = "github_request",
  requestId = "unknown",
): Promise<any> {
  const response = await fetcher(`https://api.github.com${path}`, {
    ...init,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${config.token}`,
      "x-github-api-version": "2022-11-28",
      ...(init.body ? { "content-type": "application/json" } : {}),
      ...init.headers,
    },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const raw = await response.text();
  let payload: any = null;
  try { payload = raw ? JSON.parse(raw) : null; } catch { /* never log raw provider data */ }
  if (!response.ok) {
    throw new GitHubEditHttpError(
      response.status,
      stage,
      requestId,
      response.headers.get("x-github-request-id"),
      response.headers.get("retry-after"),
      response.headers.get("x-ratelimit-remaining"),
      safeProviderMessage(payload, config.token),
    );
  }
  return payload;
}

export async function findExistingIssue(
  config: Config,
  requestId: string,
  fetcher: Fetcher,
  requestCreatedAt: string,
): Promise<any | null> {
  const createdAtMs = Date.parse(requestCreatedAt);
  if (!Number.isFinite(createdAtMs)) throw new Error("github_edit_invalid_request_created_at");

  // The Search API can reject valid private-repository queries with HTTP 422.
  // The Issues list endpoint is supported for private repos and lets us scan
  // only issues updated since this request was created. Because every issue
  // is updated at creation, no possible duplicate is excluded by this filter.
  const cutoffMs = createdAtMs - DEDUPE_CLOCK_SKEW_MS;
  const since = new Date(cutoffMs).toISOString();

  for (let page = 1; page <= MAX_DEDUPE_PAGES; page++) {
    const params = new URLSearchParams({
      state: "all",
      per_page: String(DEDUPE_PAGE_SIZE),
      sort: "created",
      direction: "desc",
      since,
      page: String(page),
    });
    const result = await githubRequest(
      config,
      `/repos/${config.repo}/issues?${params.toString()}`,
      {},
      fetcher,
      "dedupe_list",
      requestId,
    );
    const items = Array.isArray(result) ? result : [];
    for (const item of items) {
      const issueCreatedAt = Date.parse(String(item?.created_at ?? ""));
      // Results are sorted newest-first. Once we cross the cutoff, no later
      // page can contain an issue created after this request.
      if (Number.isFinite(issueCreatedAt) && issueCreatedAt < cutoffMs) return null;
      if (!item?.pull_request && typeof item?.body === "string" && item.body.includes(marker(requestId))) {
        return item;
      }
    }
    if (items.length < DEDUPE_PAGE_SIZE) return null;
  }

  // Never create an issue if the scan was truncated: doing so could duplicate
  // an issue created by a previous attempt whose response was lost.
  throw new Error("github_edit_dedupe_scan_incomplete");
}

export async function publishIssue(
  config: Config,
  row: any,
  fetcher: Fetcher,
  onStage: (stage: string) => void = () => {},
  intake: StoredIntakeRead | null = null,
): Promise<{ number: number; html_url: string }> {
  const requestId = String(row.request_id);
  onStage("repository_check");
  const repository = await githubRequest(config, `/repos/${config.repo}`, {}, fetcher, "repository_check", requestId);
  if (repository?.private !== true) {
    console.error("factory_github_edit_repository_rejected", { requestId, repo: config.repo, isPrivate: repository?.private === true });
    throw new Error("github_edit_repository_must_be_private");
  }
  console.info("factory_github_edit_stage_succeeded", { requestId, stage: "repository_check", repo: config.repo });
  // List recent issues first to make retries idempotent if GitHub created the issue but
  // the function crashed before recording the outbox success.
  onStage("dedupe_list");
  const existing = await findExistingIssue(config, requestId, fetcher, String(row.created_at));
  if (existing) {
    console.info("factory_github_edit_stage_succeeded", { requestId, stage: "dedupe_list", outcome: "existing_issue_found", issueNumber: Number(existing.number) });
    return { number: Number(existing.number), html_url: String(existing.html_url) };
  }
  console.info("factory_github_edit_stage_succeeded", { requestId, stage: "dedupe_list", outcome: "no_existing_issue" });

  const title = `[تعديل نسخة] ${String(row.public_code)} — ${requestId.slice(0, 8).toUpperCase()}`;
  onStage("issue_create");
  const created = await githubRequest(config, `/repos/${config.repo}/issues`, {
    method: "POST",
    body: JSON.stringify({ title, body: issueBody(row, intake) }),
  }, fetcher, "issue_create", requestId);
  if (!Number.isSafeInteger(created?.number) || typeof created?.html_url !== "string") {
    throw new Error("github_edit_invalid_issue_response");
  }
  console.info("factory_github_edit_stage_succeeded", { requestId, stage: "issue_create", issueNumber: Number(created.number) });
  return { number: Number(created.number), html_url: String(created.html_url) };
}

async function backfill(db: Query, config: Config): Promise<void> {
  const rows = await db`
    SELECT r.id AS request_id
    FROM factory_edit_requests r
    LEFT JOIN factory_github_edit_outbox o ON o.request_id=r.id
    WHERE o.request_id IS NULL
      AND r.created_at >= ${config.activatedAfter.toISOString()}::timestamptz
    ORDER BY r.created_at ASC
    LIMIT 50
  `;
  for (const row of rows) {
    await db`
      INSERT INTO factory_github_edit_outbox(request_id)
      VALUES (${String(row.request_id)}::uuid)
      ON CONFLICT (request_id) DO NOTHING
    `;
  }
}

async function claimBatch(db: Query, limit: number = BATCH_SIZE): Promise<any[]> {
  return db`
    WITH picked AS (
      SELECT o.request_id
      FROM factory_github_edit_outbox o
      WHERE (o.status='pending' AND o.attempts < ${MAX_ATTEMPTS})
         OR (o.status='sending' AND o.attempts < ${MAX_ATTEMPTS}
             AND o.updated_at < NOW() - INTERVAL '10 minutes')
      ORDER BY o.created_at ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE factory_github_edit_outbox o
    SET status='sending', attempts=o.attempts+1, updated_at=NOW()
    FROM picked p
    WHERE o.request_id=p.request_id
    RETURNING o.request_id, o.attempts
  `;
}

// Status sync back to the issue. The admin's Telegram action is the source of
// truth and it never waits on GitHub: it only marks what needs syncing, and
// the outbox processor (webhook post-processing and the daily cron) posts the
// comment and closes the issue. Without this the repository would be a copy
// that never reflects what actually happened.
const SYNC_COMMENT: Record<string, string> = {
  in_progress: "## الحالة: قيد التنفيذ\n\nبدأ تنفيذ التعديل المطلوب على هذه النسخة.",
  completed: "## الحالة: تم التنفيذ\n\nتم تنفيذ التعديل على هذه النسخة، وأُغلق الطلب.",
  rejected: "## الحالة: مرفوض\n\nتم رفض الطلب وإبلاغ صاحبه، وأُعيد الرصيد حسب نوعه.",
};

export function isSyncAction(action: unknown): boolean {
  return typeof action === "string" && Object.prototype.hasOwnProperty.call(SYNC_COMMENT, action);
}

// Called from the admin transition path. One UPDATE, no network, and a no-op
// when the request was never mirrored (feature off, or the issue failed to
// publish), so it can never delay or fail the customer's notification.
export async function markIssueSync(db: Query, requestId: string, action: string): Promise<boolean> {
  if (!isSyncAction(action)) return false;
  try {
    const rows = await db`
      UPDATE factory_github_edit_outbox
      SET sync_action=${action}, sync_attempts=0, synced_at=NULL, updated_at=NOW()
      WHERE request_id=${requestId}::uuid AND issue_number IS NOT NULL
      RETURNING request_id
    `;
    return rows.length > 0;
  } catch (error) {
    console.error("factory_github_edit_sync_mark_failed", { requestId, errorType: error instanceof Error ? error.name : "unknown" });
    return false;
  }
}

async function claimSyncBatch(db: Query, limit: number): Promise<any[]> {
  return db`
    WITH picked AS (
      SELECT o.request_id
      FROM factory_github_edit_outbox o
      WHERE o.sync_action IS NOT NULL AND o.synced_at IS NULL
        AND o.sync_attempts < ${MAX_ATTEMPTS}
        AND o.issue_number IS NOT NULL
      ORDER BY o.updated_at ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    UPDATE factory_github_edit_outbox o
    SET sync_attempts=o.sync_attempts+1, updated_at=NOW()
    FROM picked p
    WHERE o.request_id=p.request_id
    RETURNING o.request_id, o.issue_number, o.sync_action
  `;
}

export async function syncIssueStatuses(
  db: Query,
  config: Config | null,
  fetcher: Fetcher = fetch,
  budgetMs: number = DEFAULT_BUDGET_MS,
  batchSize: number = 3,
): Promise<{ synced: number; failed: number }> {
  if (!config) return { synced: 0, failed: 0 };
  await ensureGitHubEditOutboxSchema(db);
  const claimed = await claimSyncBatch(db, batchSize);
  const deadline = Date.now() + budgetMs;
  let synced = 0;
  let failed = 0;
  for (const item of claimed) {
    const requestId = String(item.request_id);
    const issueNumber = Number(item.issue_number);
    const action = String(item.sync_action ?? "");
    if (Date.now() >= deadline) {
      // Give the attempt back: nothing was sent, so this is not a failure.
      await db`UPDATE factory_github_edit_outbox SET sync_attempts=GREATEST(sync_attempts-1,0), updated_at=NOW() WHERE request_id=${requestId}::uuid`;
      continue;
    }
    const comment = SYNC_COMMENT[action];
    if (!comment || !Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
      await db`UPDATE factory_github_edit_outbox SET synced_at=NOW(), last_error='sync_action_unsupported', updated_at=NOW() WHERE request_id=${requestId}::uuid`;
      continue;
    }
    try {
      await githubRequest(
        config,
        `/repos/${config.repo}/issues/${issueNumber}/comments`,
        { method: "POST", body: JSON.stringify({ body: comment }) },
        fetcher,
        "issue_comment",
        requestId,
      );
      if (action === "completed" || action === "rejected") {
        await githubRequest(
          config,
          `/repos/${config.repo}/issues/${issueNumber}`,
          { method: "PATCH", body: JSON.stringify({ state: "closed" }) },
          fetcher,
          "issue_close",
          requestId,
        );
      }
      await db`UPDATE factory_github_edit_outbox SET synced_at=NOW(), last_error=NULL, updated_at=NOW() WHERE request_id=${requestId}::uuid`;
      console.info("factory_github_edit_sync_succeeded", { requestId, issueNumber, action });
      synced++;
    } catch (error) {
      const httpError = error instanceof GitHubEditHttpError ? error : null;
      console.error("factory_github_edit_sync_failed", {
        requestId,
        issueNumber,
        action,
        stage: httpError ? httpError.stage : "unknown",
        status: httpError ? httpError.status : null,
        providerMessage: httpError ? httpError.providerMessage : null,
      });
      await db`
        UPDATE factory_github_edit_outbox
        SET last_error=${httpError ? `sync_http_${httpError.status}` : "sync_failed"}, updated_at=NOW()
        WHERE request_id=${requestId}::uuid
      `;
      failed++;
    }
  }
  return { synced, failed };
}

export async function processGitHubEditOutbox(
  db: Query,
  config: Config | null,
  fetcher: Fetcher = fetch,
  budgetMs: number = DEFAULT_BUDGET_MS,
  batchSize: number = BATCH_SIZE,
): Promise<{ sent: number; failed: number; synced: number }> {
  if (!config) return { sent: 0, failed: 0, synced: 0 };
  await ensureGitHubEditOutboxSchema(db);
  await backfill(db, config);
  const claimed = await claimBatch(db, batchSize);
  console.info("factory_github_edit_batch_claimed", { claimedCount: claimed.length, batchSize, budgetMs });
  const deadline = Date.now() + budgetMs;
  let sent = 0;
  let failed = 0;

  for (const item of claimed) {
    const requestId = String(item.request_id);
    const attempts = Number(item.attempts);
    let currentStage = "load_request";
    console.info("factory_github_edit_delivery_started", { requestId, attempt: attempts });
    if (Date.now() >= deadline) {
      await db`UPDATE factory_github_edit_outbox SET status='pending', updated_at=NOW() WHERE request_id=${requestId}::uuid`;
      continue;
    }
    try {
      const rows = await db`
        SELECT r.id AS request_id, r.public_code, r.request_text, r.payment_source, r.created_at,
          r.scope, r.template_repo, r.template_commit, r.template_commit_at,
          i.template_key, i.bot_username
        FROM factory_edit_requests r
        JOIN factory_instances i ON i.id=r.instance_id
        WHERE r.id=${requestId}::uuid
        LIMIT 1
      `;
      if (!rows.length) throw new Error("github_edit_request_missing");
      currentStage = "load_intake_read";
      // The intent gate's read travels with the request. It is optional: a
      // request whose read is missing (gate off, or a database hiccup) still
      // becomes an issue, because the request itself is what matters.
      let intake: StoredIntakeRead | null = null;
      try {
        const intakeRows = await db`
          SELECT read_json, clarification_text, reply_mode, delivery_status
          FROM factory_intake_reads WHERE request_id=${requestId}::uuid LIMIT 1
        `;
        if (intakeRows.length) {
          intake = {
            request_id: requestId,
            read: intakeRows[0].read_json as StoredIntakeRead["read"],
            clarification: String(intakeRows[0].clarification_text),
            reply_mode: String(intakeRows[0].reply_mode) === "review" ? "review" : "auto",
            delivery_status: String(intakeRows[0].delivery_status) as StoredIntakeRead["delivery_status"],
          };
        }
      } catch (error) {
        console.error("factory_github_edit_intake_read_unavailable", { requestId, errorType: error instanceof Error ? error.name : "unknown" });
      }
      currentStage = "publish_issue";
      const issue = await publishIssue(config, rows[0], fetcher, (stage) => { currentStage = stage; }, intake);
      await db`
        UPDATE factory_github_edit_outbox
        SET status='sent', issue_number=${issue.number}, issue_url=${issue.html_url},
          sent_at=NOW(), last_error=NULL, updated_at=NOW()
        WHERE request_id=${requestId}::uuid
      `;
      sent++;
      console.info("factory_github_edit_delivery_succeeded", { requestId, attempt: attempts, issueNumber: issue.number, durationMs: Date.now() - (deadline - budgetMs) });
    } catch (error) {
      const code = error instanceof Error && (
        /^github_edit_http_\\d+$/.test(error.message)
        || error.message === "github_edit_repository_must_be_private"
        || error.message === "github_edit_dedupe_scan_incomplete"
        || error.message === "github_edit_invalid_request_created_at"
      )
        ? error.message
        : error instanceof Error ? error.name : "unknown";
      if (error instanceof GitHubEditHttpError) {
        console.error("factory_github_edit_delivery_failed", {
          requestId, attempt: attempts, stage: error.stage, status: error.status,
          githubRequestId: error.githubRequestId, retryAfter: error.retryAfter,
          rateLimitRemaining: error.rateLimitRemaining,
          providerMessage: error.providerMessage,
        });
      } else {
        console.error("factory_github_edit_delivery_failed", {
          requestId, attempt: attempts, stage: currentStage,
          errorCode: code, errorType: error instanceof Error ? error.name : "unknown",
          ...(error instanceof Error && error.message === "github_edit_dedupe_scan_incomplete"
            ? { dedupeScanComplete: false }
            : {}),
        });
      }
      await db`
        UPDATE factory_github_edit_outbox
        SET status=${attempts >= MAX_ATTEMPTS ? "failed" : "pending"},
          last_error=${code}, updated_at=NOW()
        WHERE request_id=${requestId}::uuid
      `;
      failed++;
    }
  }
  const remaining = Math.max(1_000, deadline - Date.now());
  const sync = await syncIssueStatuses(db, config, fetcher, remaining, batchSize);
  return { sent, failed, synced: sync.synced };
}

export async function processGitHubEditOutboxSafely(db: Query, budgetMs = DEFAULT_BUDGET_MS, batchSize = BATCH_SIZE): Promise<void> {
  const startedAt = Date.now();
  try {
    const config = githubEditConfigFromEnv();
    if (!config) return;
    const result = await processGitHubEditOutbox(db, config, fetch, budgetMs, batchSize);
    if (result.sent || result.failed || result.synced) {
      console.warn("factory_github_edit_outbox_processed", { ...result, duration_ms: Date.now() - startedAt });
    }
  } catch (error) {
    console.error("factory_github_edit_outbox_failed", {
      stage: "outbox_processing",
      errorType: error instanceof Error ? error.name : "unknown",
      duration_ms: Date.now() - startedAt,
    });
  }
}
