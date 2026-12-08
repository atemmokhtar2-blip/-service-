import test from "node:test";
import assert from "node:assert/strict";
import { githubEditConfigFromEnv } from "../src/github-edit-intake.ts";

test("GitHub edit intake is disabled unless explicitly enabled", () => {
  assert.equal(githubEditConfigFromEnv({}), null);
  assert.equal(githubEditConfigFromEnv({ GITHUB_EDIT_REQUESTS_ENABLED: "false" }), null);
});

test("GitHub edit intake requires a private-repository target, token and explicit cutoff", () => {
  assert.equal(githubEditConfigFromEnv({
    GITHUB_EDIT_REQUESTS_ENABLED: "true",
    GITHUB_EDIT_REQUESTS_REPO: "owner/repo",
    GITHUB_EDIT_REQUESTS_TOKEN: "test-token",
  }), null);
  assert.equal(githubEditConfigFromEnv({
    GITHUB_EDIT_REQUESTS_ENABLED: "true",
    GITHUB_EDIT_REQUESTS_REPO: "not-a-repo",
    GITHUB_EDIT_REQUESTS_TOKEN: "test-token",
    GITHUB_EDIT_REQUESTS_ACTIVATED_AFTER: "2026-11-24T00:00:00.000Z",
  }), null);
});

test("GitHub edit intake accepts a fully configured target", () => {
  const config = githubEditConfigFromEnv({
    GITHUB_EDIT_REQUESTS_ENABLED: "true",
    GITHUB_EDIT_REQUESTS_REPO: "atemmokhtar2-blip/XELVOR-EDIT-REQUESTS",
    GITHUB_EDIT_REQUESTS_TOKEN: "test-token",
    GITHUB_EDIT_REQUESTS_ACTIVATED_AFTER: "2026-11-24T00:00:00.000Z",
  });
  assert.ok(config);
  assert.equal(config.repo, "atemmokhtar2-blip/XELVOR-EDIT-REQUESTS");
  assert.equal(config.activatedAfter.toISOString(), "2026-11-24T00:00:00.000Z");
});


test("dedupe lists private-repository issues instead of using Search API", async () => {
  const { findExistingIssue } = await import("../src/github-edit-intake.ts");
  const calls: string[] = [];
  const fetcher = async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    return new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } });
  };
  const result = await findExistingIssue(
    { repo: "owner/private-repo", token: "test-token", activatedAfter: new Date("2026-11-24T00:00:00.000Z") },
    "3afcf0a0-ea7d-42ff-a6e8-ce7562752c15",
    fetcher as typeof fetch,
    "2026-11-27T07:00:00.000Z",
  );
  assert.equal(result, null);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes("/repos/owner/private-repo/issues?"));
  assert.ok(calls[0].includes("state=all"));
  assert.ok(calls[0].includes("sort=created"));
  assert.ok(!calls[0].includes("search/issues"));
});

test("dedupe reuses an existing issue marker and ignores pull requests", async () => {
  const { findExistingIssue } = await import("../src/github-edit-intake.ts");
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return new Response(JSON.stringify([
      { number: 9, html_url: "https://github.com/owner/repo/pull/9", pull_request: {}, body: "<!-- xelvor-edit-request:3afcf0a0-ea7d-42ff-a6e8-ce7562752c15 -->", created_at: "2026-11-27T07:02:00Z" },
      { number: 8, html_url: "https://github.com/owner/repo/issues/8", body: "<!-- xelvor-edit-request:3afcf0a0-ea7d-42ff-a6e8-ce7562752c15 -->", created_at: "2026-11-27T07:01:00Z" }
    ]), { status: 200, headers: { "content-type": "application/json" } });
  };
  const result = await findExistingIssue(
    { repo: "owner/private-repo", token: "test-token", activatedAfter: new Date("2026-11-24T00:00:00.000Z") },
    "3afcf0a0-ea7d-42ff-a6e8-ce7562752c15",
    fetcher as typeof fetch,
    "2026-11-27T07:00:00.000Z",
  );
  assert.equal(result.number, 8);
  assert.equal(calls, 1);
});

test("dedupe paginates and fails closed when the scan cannot be completed", async () => {
  const { findExistingIssue } = await import("../src/github-edit-intake.ts");
  let calls = 0;
  const fetcher = async () => {
    calls++;
    const items = Array.from({ length: 100 }, (_, index) => ({
      number: 1000 - index,
      body: "unrelated",
      created_at: "2026-11-27T07:02:00Z",
    }));
    return new Response(JSON.stringify(items), { status: 200, headers: { "content-type": "application/json" } });
  };
  await assert.rejects(
    findExistingIssue(
      { repo: "owner/private-repo", token: "test-token", activatedAfter: new Date("2026-11-24T00:00:00.000Z") },
      "3afcf0a0-ea7d-42ff-a6e8-ce7562752c15",
      fetcher as typeof fetch,
      "2026-11-27T07:00:00.000Z",
    ),
    /github_edit_dedupe_scan_incomplete/,
  );
  assert.equal(calls, 2);
});

test("GitHub HTTP errors expose only a short sanitized provider message", async () => {
  const { findExistingIssue } = await import("../src/github-edit-intake.ts");
  const secret = "test-secret-token";
  const fetcher = async () => new Response(JSON.stringify({
    message: `Validation Failed: ${secret}\nextra`,
    errors: [{ message: "invalid query" }],
  }), { status: 422, headers: { "content-type": "application/json" } });
  await assert.rejects(
    findExistingIssue(
      { repo: "owner/private-repo", token: secret, activatedAfter: new Date("2026-11-24T00:00:00.000Z") },
      "3afcf0a0-ea7d-42ff-a6e8-ce7562752c15",
      fetcher as typeof fetch,
      "2026-11-27T07:00:00.000Z",
    ),
    (error: any) => {
      assert.equal(error.status, 422);
      assert.equal(error.providerMessage, "Validation Failed: [redacted] extra");
      assert.doesNotMatch(error.providerMessage, /test-secret-token/);
      return true;
    },
  );
});


test("publishing creates once and reuses the same issue after a retry", async () => {
  const { publishIssue } = await import("../src/github-edit-intake.ts");
  const requestId = "3afcf0a0-ea7d-42ff-a6e8-ce7562752c15";
  let storedIssue: any = null;
  let createCount = 0;
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/repos/owner/private-repo")) {
      return new Response(JSON.stringify({ private: true }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.includes("/issues?")) {
      return new Response(JSON.stringify(storedIssue ? [storedIssue] : []), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.endsWith("/issues") && init?.method === "POST") {
      createCount++;
      const body = JSON.parse(String(init.body));
      storedIssue = {
        number: 41,
        html_url: "https://github.com/owner/private-repo/issues/41",
        body: body.body,
        created_at: "2026-11-27T07:01:00.000Z",
      };
      return new Response(JSON.stringify(storedIssue), { status: 201, headers: { "content-type": "application/json" } });
    }
    throw new Error("unexpected_test_request");
  };
  const config = {
    repo: "owner/private-repo",
    token: "test-token",
    activatedAfter: new Date("2026-11-24T00:00:00.000Z"),
  };
  const row = {
    request_id: requestId,
    public_code: "XLV-TEST",
    request_text: "test request",
    payment_source: "free",
    created_at: "2026-11-27T07:00:00.000Z",
    template_key: "test-template",
    bot_username: null,
  };
  const first = await publishIssue(config, row, fetcher as typeof fetch);
  const retry = await publishIssue(config, row, fetcher as typeof fetch);
  assert.equal(first.number, 41);
  assert.equal(retry.number, 41);
  assert.equal(createCount, 1);
});

test("the issue carries the code version, the scope and a machine-readable block", async () => {
  const { issueBody, machinePayload } = await import("../src/github-edit-intake.ts");
  const row = {
    request_id: "7c2a9e10-4b1d-4f6e-9a3c-5d8e2f1a0b77",
    public_code: "XV-3F9A2C7B1D4E",
    template_key: "download",
    bot_username: "hatem_dl_bot",
    payment_source: "free",
    created_at: "2026-12-08T12:50:00.000Z",
    request_text: "عايز الصوت ينزل بجودة أعلى",
    scope: "instance",
    template_repo: "atemmokhtar2-blip/download",
    template_commit: "a096b70dc00b52c760fe7a7d9850ea1d5a881089",
    template_commit_at: "2026-11-27T08:04:48.000Z",
  };
  const body = issueBody(row);
  assert.match(body, /نسخة الكود وقت الطلب:\*\* atemmokhtar2-blip\/download @ a096b70 \(2026-11-27\)/);
  assert.match(body, /نطاق التعديل:\*\* instance/);
  assert.match(body, /<!-- xelvor-edit-request:7c2a9e10-4b1d-4f6e-9a3c-5d8e2f1a0b77 -->/);

  const block = body.split("```json\n")[1].split("\n```")[0];
  const payload = JSON.parse(block) as any;
  assert.deepEqual(payload, machinePayload(row) as any);
  assert.equal(payload.schema, "xelvor.edit_request/1");
  assert.equal(payload.scope, "instance");
  assert.equal(payload.version.repo, "atemmokhtar2-blip/download");
  assert.equal(payload.version.commit, "a096b70dc00b52c760fe7a7d9850ea1d5a881089");
  assert.equal(payload.version.committed_at, "2026-11-27T08:04:48.000Z");
  assert.equal(payload.request_text, "عايز الصوت ينزل بجودة أعلى");
});

test("an unknown version is stated plainly instead of guessed", async () => {
  const { issueBody } = await import("../src/github-edit-intake.ts");
  const body = issueBody({
    request_id: "7c2a9e10-4b1d-4f6e-9a3c-5d8e2f1a0b77",
    public_code: "XV-3F9A2C7B1D4E",
    template_key: "marayti",
    bot_username: null,
    payment_source: "paid",
    created_at: "2026-12-08T12:50:00.000Z",
    request_text: "change the reply text",
    scope: null,
    template_repo: null,
    template_commit: null,
    template_commit_at: null,
  });
  assert.match(body, /نسخة الكود وقت الطلب:\*\* غير معروف/);
  assert.match(body, /نطاق التعديل:\*\* instance/);
  const payload = JSON.parse(body.split("```json\n")[1].split("\n```")[0]) as any;
  assert.equal(payload.version.commit, null);
  assert.equal(payload.scope, "instance");
  assert.equal(payload.bot_username, null);
});

test("a fence inside the customer text cannot break the machine block", async () => {
  const { issueBody } = await import("../src/github-edit-intake.ts");
  const body = issueBody({
    request_id: "7c2a9e10-4b1d-4f6e-9a3c-5d8e2f1a0b77",
    public_code: "XV-3F9A2C7B1D4E",
    template_key: "download",
    bot_username: "b",
    payment_source: "free",
    created_at: "2026-12-08T12:50:00.000Z",
    request_text: "خلي الرد ```json\n{}\n``` كذا",
    scope: "instance",
    template_repo: null,
    template_commit: null,
    template_commit_at: null,
  });
  // The quoted customer text carries no live fence, so the only machine block
  // in the body is the one the factory wrote.
  assert.equal(body.split("```json\n").length, 2);
  const quoted = body.split("## وصف العميل")[1].split("## سير العمل")[0];
  assert.ok(!quoted.includes("```json"));
  const start = body.lastIndexOf("```json\n") + "```json\n".length;
  const payload = JSON.parse(body.slice(start).split("\n```")[0]) as any;
  assert.equal(payload.request_text, "خلي الرد ```json\n{}\n``` كذا");
});

test("admin status changes are mirrored to the issue: comment, then close", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { readFile } = await import("node:fs/promises");
  const { randomUUID } = await import("node:crypto");
  const { ensureGitHubEditOutboxSchema, markIssueSync, syncIssueStatuses } = await import("../src/github-edit-intake.ts");
  const pg = new PGlite();
  await pg.exec(await readFile("src/db/schema.sql", "utf8"));
  const db = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? "$" + (i + 1) : ""), "");
    return (await pg.query(text, values)).rows as any[];
  };
  await ensureGitHubEditOutboxSchema(db);
  const instanceId = randomUUID();
  const requestId = randomUUID();
  await pg.query("INSERT INTO factory_users(telegram_user_id) VALUES (1)");
  await pg.query(`INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code)
    VALUES ($1, 1, 'download', 'active', $2, 'XV-TESTCODE')`, [instanceId, randomUUID()]);
  await pg.query(`INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source)
    VALUES ($1, $2, 1, 'XV-TESTCODE', 'change it', 'pending', 'free')`, [requestId, instanceId]);
  await pg.query(`INSERT INTO factory_github_edit_outbox(request_id, status, issue_number, issue_url, sent_at)
    VALUES ($1, 'sent', 42, 'https://github.com/o/r/issues/42', NOW())`, [requestId]);

  const calls: { method: string; url: string; body: any }[] = [];
  const fetcher = async (input: any, init: any = {}) => {
    calls.push({ method: init.method ?? "GET", url: String(input), body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify({ id: 1 }), { status: 201, headers: { "content-type": "application/json" } });
  };
  const config = { repo: "owner/private-repo", token: "t", activatedAfter: new Date("2026-11-24T00:00:00.000Z") };

  assert.equal(await markIssueSync(db, requestId, "completed"), true);
  assert.equal(await markIssueSync(db, requestId, "nonsense"), false);
  const first = await syncIssueStatuses(db, config, fetcher as typeof fetch, 5_000, 5);
  assert.equal(first.synced, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].method, "POST");
  assert.ok(calls[0].url.endsWith("/repos/owner/private-repo/issues/42/comments"));
  assert.match(calls[0].body.body, /تم التنفيذ/);
  assert.equal(calls[1].method, "PATCH");
  assert.ok(calls[1].url.endsWith("/repos/owner/private-repo/issues/42"));
  assert.equal(calls[1].body.state, "closed");

  // Already synced: a second pass sends nothing.
  const second = await syncIssueStatuses(db, config, fetcher as typeof fetch, 5_000, 5);
  assert.equal(second.synced, 0);
  assert.equal(calls.length, 2);
});

test("an in-progress status comments without closing the issue", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { readFile } = await import("node:fs/promises");
  const { randomUUID } = await import("node:crypto");
  const { ensureGitHubEditOutboxSchema, markIssueSync, syncIssueStatuses } = await import("../src/github-edit-intake.ts");
  const pg = new PGlite();
  await pg.exec(await readFile("src/db/schema.sql", "utf8"));
  const db = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? "$" + (i + 1) : ""), "");
    return (await pg.query(text, values)).rows as any[];
  };
  await ensureGitHubEditOutboxSchema(db);
  const instanceId = randomUUID();
  const requestId = randomUUID();
  await pg.query("INSERT INTO factory_users(telegram_user_id) VALUES (1)");
  await pg.query(`INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code)
    VALUES ($1, 1, 'download', 'active', $2, 'XV-TESTCODE')`, [instanceId, randomUUID()]);
  await pg.query(`INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source)
    VALUES ($1, $2, 1, 'XV-TESTCODE', 'change it', 'pending', 'free')`, [requestId, instanceId]);
  await pg.query(`INSERT INTO factory_github_edit_outbox(request_id, status, issue_number, issue_url, sent_at)
    VALUES ($1, 'sent', 7, 'https://github.com/o/r/issues/7', NOW())`, [requestId]);

  const calls: string[] = [];
  const fetcher = async (input: any) => {
    calls.push(String(input));
    return new Response(JSON.stringify({ id: 1 }), { status: 201, headers: { "content-type": "application/json" } });
  };
  const config = { repo: "owner/private-repo", token: "t", activatedAfter: new Date("2026-11-24T00:00:00.000Z") };
  await markIssueSync(db, requestId, "in_progress");
  const result = await syncIssueStatuses(db, config, fetcher as typeof fetch, 5_000, 5);
  assert.equal(result.synced, 1);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].endsWith("/issues/7/comments"));
});

test("a request that was never mirrored is left alone by the status sync", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { readFile } = await import("node:fs/promises");
  const { randomUUID } = await import("node:crypto");
  const { ensureGitHubEditOutboxSchema, markIssueSync, syncIssueStatuses } = await import("../src/github-edit-intake.ts");
  const pg = new PGlite();
  await pg.exec(await readFile("src/db/schema.sql", "utf8"));
  const db = async (strings: TemplateStringsArray, ...values: any[]) => {
    const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? "$" + (i + 1) : ""), "");
    return (await pg.query(text, values)).rows as any[];
  };
  await ensureGitHubEditOutboxSchema(db);
  const instanceId = randomUUID();
  const requestId = randomUUID();
  await pg.query("INSERT INTO factory_users(telegram_user_id) VALUES (1)");
  await pg.query(`INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code)
    VALUES ($1, 1, 'download', 'active', $2, 'XV-TESTCODE')`, [instanceId, randomUUID()]);
  await pg.query(`INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source)
    VALUES ($1, $2, 1, 'XV-TESTCODE', 'change it', 'pending', 'free')`, [requestId, instanceId]);
  await pg.query(`INSERT INTO factory_github_edit_outbox(request_id, status) VALUES ($1, 'failed')`, [requestId]);

  assert.equal(await markIssueSync(db, requestId, "completed"), false);
  const fetcher = async () => {
    throw new Error("no network call expected");
  };
  const config = { repo: "owner/private-repo", token: "t", activatedAfter: new Date("2026-11-24T00:00:00.000Z") };
  const result = await syncIssueStatuses(db, config, fetcher as typeof fetch, 5_000, 5);
  assert.equal(result.synced, 0);
});
