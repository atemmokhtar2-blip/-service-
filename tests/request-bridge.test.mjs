import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { compiled } from './compiled-source.mjs';

// The bridge imports other source modules by their .js specifiers, so it is
// exercised through the same transpiled copy the runtime uses.
const {
  agentReplyMarker,
  activeOwnerThread,
  appendOwnerAnswer,
  appendUserMessage,
  handleOwnerConversation,
  openRequestFromMessage,
  ensureRequestBridgeSchema,
  parseAgentReply,
  parseUserMessage,
  processRequestBridge,
  shouldPromptCreateBot,
  recordAgentReply,
  userMessageMarker,
} = await import(compiled('request-bridge.js'));
const { encryptToken } = await import(compiled('security.js'));
const { ensureGitHubEditOutboxSchema } = await import(compiled('github-edit-intake.js'));

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
const BOT_TOKEN = '7654321098:AAF9xQzLmNoPqRsTuVwXyZaBcDeFgHiJkLm';
// The reply goes out from the factory bot, in the owner's chat with it.
process.env.FACTORY_BOT_TOKEN = BOT_TOKEN;
// The issue mirror must be configured for the conversation entry point to have
// somewhere to append a message.
process.env.GITHUB_EDIT_REQUESTS_ENABLED = 'true';
process.env.GITHUB_EDIT_REQUESTS_REPO = 'owner/repo';
process.env.GITHUB_EDIT_REQUESTS_TOKEN = 'test-token';
process.env.GITHUB_EDIT_REQUESTS_ACTIVATED_AFTER = '2026-12-01T00:00:00.000Z';

function adapter(pg) {
  return async (strings, ...values) => {
    const text = strings.reduce((s, part, i) => s + part + (i < values.length ? '$' + (i + 1) : ''), '');
    return (await pg.query(text, values)).rows;
  };
}

async function fixture() {
  const pg = new PGlite();
  await pg.exec(await readFile(new URL('../src/db/schema.sql', import.meta.url), 'utf8'));
  const db = adapter(pg);
  await ensureRequestBridgeSchema(db);
  await ensureGitHubEditOutboxSchema(db);
  await pg.query('INSERT INTO factory_users(telegram_user_id) VALUES (1), (2)');
  const make = async (ownerId, publicCode, chatId) => {
    const instanceId = randomUUID();
    await pg.query(
      `INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code, encrypted_token)
       VALUES ($1,$2,'marayti','active',$3,$4,$5)`,
      [instanceId, ownerId, randomUUID(), publicCode, encryptToken(BOT_TOKEN)],
    );
    const requestId = randomUUID();
    await pg.query(
      `INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source, owner_chat_id)
       VALUES ($1,$2,$3,$4,'عايز اغير رسالة الترحيب','pending','free',$5)`,
      [requestId, instanceId, ownerId, publicCode, chatId],
    );
    const issueNumber = Math.floor(Math.random() * 900) + 100;
    await pg.query(
      `INSERT INTO factory_github_edit_outbox(request_id, status, issue_number) VALUES ($1,'sent',$2)`,
      [requestId, issueNumber],
    );
    return { instanceId, requestId, issueNumber, chatId };
  };
  return { pg, db, make };
}

test('a reply counts only when the marker comes first and names the request', () => {
  const requestId = randomUUID();
  const body = `${agentReplyMarker(requestId)}\nقريت طلبك، وعايز أعرف حاجة واحدة بس: النص اللي عايزه إيه؟`;
  assert.deepEqual(parseAgentReply(body), { requestId, text: 'قريت طلبك، وعايز أعرف حاجة واحدة بس: النص اللي عايزه إيه؟' });

  assert.equal(parseAgentReply('قريت طلبك، هعملها حالا'), null, 'unmarked text is not a reply');
  assert.equal(parseAgentReply(`ملاحظة\n${agentReplyMarker(requestId)}\nنص`), null, 'marker must be first');
  assert.equal(parseAgentReply(agentReplyMarker('not-a-uuid')), null, 'the marker must name a request');
  assert.equal(parseAgentReply(`${agentReplyMarker(requestId)}\n   `), null, 'empty replies are not sent');
});

test('the user marker round-trips and carries the source message', () => {
  const requestId = randomUUID();
  const marker = userMessageMarker(requestId, 'tg:42');
  const parsed = parseUserMessage(`<!-- something else -->\n${marker}\n> text`);
  assert.equal(parsed.requestId, requestId);
  assert.equal(parsed.sourceKey, 'tg:42');
});

test('the same agent comment is recorded once, whatever the poll repeats', async () => {
  const f = await fixture();
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    assert.equal(await recordAgentReply(f.db, { requestId: a.requestId, commentId: 777, text: 'رد' }), true);
    assert.equal(await recordAgentReply(f.db, { requestId: a.requestId, commentId: 777, text: 'رد' }), false);
    const rows = await f.db`SELECT count(*) AS n FROM factory_request_messages WHERE direction='agent'`;
    assert.equal(Number(rows[0].n), 1);
  } finally { await f.pg.close(); }
});

test('an agent reply reaches the customer chat once, through the factory bot', async () => {
  const f = await fixture();
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    calls.push({ target, body: init.body ? JSON.parse(String(init.body)) : null });
    if (target.includes('api.github.com')) {
      const requestId = f.ids.a.requestId;
      return new Response(JSON.stringify([
        { id: 9001, body: `${agentReplyMarker(requestId)}\nاللي فهمته إنك عايز تغيّر رسالة الترحيب. صح؟`, created_at: '2026-12-11T09:00:00Z' },
        { id: 9002, body: 'ملاحظة داخلية، مش رد', created_at: '2026-12-11T09:00:01Z' },
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    f.ids = { a };
    const config = { repo: 'owner/repo', token: 'test-token' };
    const first = await processRequestBridge(f.db, config);
    assert.equal(first.recorded, 1);
    assert.equal(first.delivered, 1);
    const telegram = calls.filter((call) => call.target.includes('api.telegram.org'));
    assert.equal(telegram.length, 1);
    assert.ok(telegram[0].target.includes(`/bot${BOT_TOKEN}/sendMessage`), 'sent by the factory bot');
    assert.equal(telegram[0].body.chat_id, 1, 'the owner chat with the factory bot');
    assert.ok(telegram[0].body.text.includes('رسالة الترحيب'));

    // A second pass has nothing new to record and never re-sends.
    const second = await processRequestBridge(f.db, config);
    assert.equal(second.recorded, 0);
    assert.equal(second.delivered, 0);
    assert.equal(calls.filter((call) => call.target.includes('api.telegram.org')).length, 1);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('a drain with nothing new costs a 304 and still sends a pending row', async () => {
  const f = await fixture();
  const polls = [];
  const sends = [];
  const original = globalThis.fetch;
  const version = 0;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('api.github.com')) {
      polls.push(init.headers?.['if-none-match'] ?? null);
      if (init.headers?.['if-none-match'] === `"etag-${version}"`) {
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json', etag: `"etag-${version}"` } });
    }
    sends.push(target);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 11 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    const config = { repo: 'owner/repo', token: 'test-token' };
    const first = await processRequestBridge(f.db, config);
    assert.equal(first.polled, 1);
    assert.equal(polls.length, 1);
    assert.equal(polls[0], null, 'the first read has nothing to compare against');
    const stored = await f.db`SELECT comments_etag FROM factory_edit_requests WHERE id=${a.requestId}::uuid`;
    assert.equal(stored[0].comments_etag, '"etag-0"');

    await f.pg.query(`INSERT INTO factory_request_messages(request_id, direction, source_key, body_text, delivery_status)
      VALUES ($1,'agent','agent:pending-1','رد','pending')`, [a.requestId]);
    const second = await processRequestBridge(f.db, config);
    assert.equal(polls[1], '"etag-0"', 'the second read is conditional');
    assert.equal(second.recorded, 0);
    assert.equal(second.delivered, 1, 'a pending row is sent whatever the comment page says');
    assert.equal(sends.length, 1);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('a send that dies on the network stays pending and the next drain sends it', async () => {
  const f = await fixture();
  const sends = [];
  const original = globalThis.fetch;
  let attempt = 0;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('api.github.com')) {
      const requestId = f.ids.a.requestId;
      // The comment is only seen once; the retry must not need a new one.
      return new Response(JSON.stringify(attempt === 0 ? [
        { id: 9201, body: `${agentReplyMarker(requestId)}\nهبدأ فيه حالا.`, created_at: '2026-12-11T16:20:00Z' },
      ] : []), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    attempt += 1;
    sends.push(target);
    if (attempt === 1) {
      // Exactly what the runtime threw: a network-level TypeError.
      const error = new TypeError('fetch failed');
      error.cause = { code: 'ENETUNREACH', message: 'connect ENETUNREACH 2001:67c:4e8:f004::9:443' };
      throw error;
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 9 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    f.ids = { a };
    const config = { repo: 'owner/repo', token: 'test-token' };
    const first = await processRequestBridge(f.db, config);
    assert.equal(first.recorded, 1);
    assert.equal(first.delivered, 0);
    assert.equal(first.failed, 1);
    const afterFailure = await f.db`SELECT delivery_status, attempts FROM factory_request_messages WHERE direction='agent'`;
    assert.equal(afterFailure[0].delivery_status, 'pending', 'a network failure is retryable, not permanent');
    assert.equal(Number(afterFailure[0].attempts), 1);

    // The next drain, with no new comment and no new message, sends it.
    const second = await processRequestBridge(f.db, config);
    assert.equal(second.recorded, 0);
    assert.equal(second.delivered, 1);
    assert.equal(second.failed, 0);
    const afterRetry = await f.db`SELECT delivery_status, attempts FROM factory_request_messages WHERE direction='agent'`;
    assert.equal(afterRetry[0].delivery_status, 'sent');
    assert.equal(Number(afterRetry[0].attempts), 2);
    assert.equal(sends.length, 2);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('two drains at once never send the same reply twice', async () => {
  const f = await fixture();
  const sends = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes('api.github.com')) {
      const requestId = f.ids.a.requestId;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return new Response(JSON.stringify([
        { id: 9101, body: `${agentReplyMarker(requestId)}\nوصلني، هبدأ فيه دلوقتي.`, created_at: '2026-12-11T10:00:00Z' },
      ]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    sends.push({ target, body: init.body ? JSON.parse(String(init.body)) : null });
    await new Promise((resolve) => setTimeout(resolve, 5));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 2 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    f.ids = { a };
    const config = { repo: 'owner/repo', token: 'test-token' };
    const [one, two] = await Promise.all([
      processRequestBridge(f.db, config),
      processRequestBridge(f.db, config),
    ]);
    assert.equal(one.recorded + two.recorded, 1, 'the comment is recorded once');
    assert.equal(one.delivered + two.delivered, 1, 'and sent once');
    assert.equal(sends.length, 1);
    const rows = await f.db`SELECT delivery_status, attempts FROM factory_request_messages WHERE direction='agent'`;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].delivery_status, 'sent');
    assert.equal(Number(rows[0].attempts), 1);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('ten owners are answered in one drain, not one after another', async () => {
  const f = await fixture();
  const sends = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes('api.github.com')) {
      return new Response(JSON.stringify([]), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    sends.push(target);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 3 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    for (let i = 0; i < 10; i += 1) {
      await f.pg.query('INSERT INTO factory_users(telegram_user_id) VALUES ($1)', [900 + i]);
      await f.make(900 + i, `XV-TEN${i}00000`, 700 + i);
    }
    const rows = await f.db`SELECT id FROM factory_edit_requests ORDER BY created_at`;
    for (const row of rows) {
      await f.pg.query(`INSERT INTO factory_request_messages(request_id, direction, source_key, body_text, delivery_status)
        VALUES ($1,'agent',$2,'رد','pending')`, [String(row.id), `agent:${String(row.id)}`]);
    }
    const started = Date.now();
    const result = await processRequestBridge(f.db, { repo: 'owner/repo', token: 'test-token' });
    const elapsed = Date.now() - started;
    assert.equal(result.delivered, 10);
    assert.equal(sends.length, 10);
    assert.ok(elapsed < 200, `ten sends took ${elapsed}ms, so they were not serialized`);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('the owner answer posts to the issue once and never twice', async () => {
  const f = await fixture();
  const posts = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    posts.push({ target: String(url), body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify({ id: 5150 }), { status: 201 });
  };
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    const config = { repo: 'owner/repo', token: 'test-token' };
    const first = await appendOwnerAnswer(f.db, config, { ownerTelegramId: 1, text: 'تمام، النص: «أهلاً»', sourceMessageId: 'm-1' });
    assert.equal(first.appended, true);
    assert.equal(posts.length, 1);
    assert.ok(posts[0].target.endsWith(`/issues/${a.issueNumber}/comments`));
    assert.ok(posts[0].body.body.includes(`xelvor-user-message:${a.requestId}:tg:m-1`));
    const again = await appendOwnerAnswer(f.db, config, { ownerTelegramId: 1, text: 'تمام، النص: «أهلاً»', sourceMessageId: 'm-1' });
    assert.equal(again.appended, false);
    assert.equal(again.reason, 'duplicate');
    assert.equal(posts.length, 1);
    const rows = await f.db`SELECT direction, delivery_status FROM factory_request_messages`;
    assert.equal(rows.length, 1);
    assert.equal(rows[0].direction, 'user');
    assert.equal(rows[0].delivery_status, 'sent');
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('a reply for one request never reaches another customer', async () => {
  const f = await fixture();
  const calls = [];
  const original = globalThis.fetch;
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    const b = await f.make(2, 'XV-BBBB2222', 502);
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      calls.push({ target, body: init.body ? JSON.parse(String(init.body)) : null });
      if (target.includes('api.github.com')) {
        // Issue A carries a comment marked for B. It is not a reply to A, and
        // issue B is empty, so nothing may be delivered to either customer.
        const onIssueA = target.includes(`/issues/${a.issueNumber}/comments`);
        const forged = b.requestId;
        return new Response(JSON.stringify(onIssueA
          ? [{ id: 9100, body: `${agentReplyMarker(forged)}\nنص موجّه لطلب تاني`, created_at: '2026-12-11T09:10:00Z' }]
          : []), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    await processRequestBridge(f.db, { repo: 'owner/repo', token: 'test-token' });
    assert.equal(calls.filter((call) => call.target.includes('api.telegram.org')).length, 0);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('a customer answer becomes one comment on their own request', async () => {
  const f = await fixture();
  const posts = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    posts.push({ target: String(url), body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify({ id: 4242 }), { status: 201 });
  };
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    const config = { repo: 'owner/repo', token: 'test-token' };
    const first = await appendUserMessage(f.db, config, { instanceId: a.instanceId, text: 'تمام، النص: «أهلاً بيك»', sourceMessageId: 'tg-1' });
    assert.equal(first.appended, true);
    assert.equal(posts.length, 1);
    assert.ok(posts[0].target.endsWith(`/issues/${a.issueNumber}/comments`));
    assert.ok(posts[0].body.body.startsWith(`<!-- xelvor-user-message:${a.requestId}:`), 'marker is the first line');
    assert.ok(posts[0].body.body.includes('tg:tg-1'));
    assert.ok(posts[0].body.body.includes('> تمام، النص: «أهلاً بيك»'));

    // The same Telegram message never posts twice.
    const again = await appendUserMessage(f.db, config, { instanceId: a.instanceId, text: 'تمام، النص: «أهلاً بيك»', sourceMessageId: 'tg-1' });
    assert.equal(again.appended, false);
    assert.equal(again.reason, 'duplicate');
    assert.equal(posts.length, 1);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('an answer with no open request posts nothing anywhere', async () => {
  const f = await fixture();
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('should not be called'); };
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    await f.pg.query(`UPDATE factory_edit_requests SET status='completed' WHERE id=$1`, [a.requestId]);
    const result = await appendUserMessage(f.db, { repo: 'owner/repo', token: 't' }, { instanceId: a.instanceId, text: 'رد', sourceMessageId: 'tg-9' });
    assert.equal(result.appended, false);
    assert.equal(result.reason, 'no_open_request');
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('a message from an owner with no open request opens one on their active copy', async () => {
  const f = await fixture();
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('no network for opening a request'); };
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    await f.pg.query(`UPDATE factory_edit_requests SET status='completed' WHERE id=$1`, [a.requestId]);
    const opened = await openRequestFromMessage(f.db, { ownerTelegramId: 1, text: 'ليه نسختي مش شغالة؟' });
    assert.ok(opened);
    const rows = await f.db`SELECT instance_id, public_code, request_text, status, payment_source FROM factory_edit_requests WHERE id=${opened.requestId}::uuid`;
    assert.equal(String(rows[0].instance_id), a.instanceId);
    assert.equal(rows[0].public_code, 'XV-AAAA1111');
    assert.equal(rows[0].status, 'pending');
    assert.equal(rows[0].payment_source, 'free');
    assert.equal(await openRequestFromMessage(f.db, { ownerTelegramId: 1, text: 'ومحتاج حاجة تانية' }), null);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('one owner has exactly one active thread, whichever copy their message comes through', async () => {
  const f = await fixture();
  const posts = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    posts.push(String(url));
    return new Response(JSON.stringify({ id: 6100 + posts.length }), { status: 201 });
  };
  try {
    // His real shape: two copies, two open requests, one person.
    const first = await f.make(1, 'XV-AAAA1111', 501);
    await f.pg.query(`UPDATE factory_instances SET template_key='download' WHERE id=$1`, [first.instanceId]);
    const second = await f.make(1, 'XV-BBBB2222', 501);
    await f.pg.query(`UPDATE factory_edit_requests SET status='completed' WHERE id=$1`, [first.requestId]);
    const thread = await activeOwnerThread(f.db, 1);
    assert.ok(thread);
    assert.equal(thread.requestId, second.requestId, 'the newest open request is the one thread');
    // A message arriving through the older copy still continues that thread.
    const viaOldCopy = await appendUserMessage(f.db, { repo: 'owner/repo', token: 't' }, {
      instanceId: first.instanceId, text: 'اهلا', sourceMessageId: 'm-1',
    });
    assert.equal(viaOldCopy.appended, true);
    assert.equal(posts.length, 1);
    assert.ok(posts[0].includes(`/issues/${second.issueNumber}/comments`), 'appended to the one thread, not the copy\'s own request');
    const onThread = await f.db`SELECT count(*)::int AS n FROM factory_request_messages WHERE request_id=${second.requestId}::uuid AND direction='user'`;
    assert.equal(Number(onThread[0].n), 1);
    // Nothing new was opened for the second copy, and the older request stayed closed.
    const open = await f.db`SELECT count(*)::int AS n FROM factory_edit_requests WHERE owner_telegram_id=1 AND status IN ('pending','in_progress')`;
    assert.equal(Number(open[0].n), 1, 'exactly one active thread for the owner');
    // Another owner's copy can never land on his request.
    const other = await f.make(2, 'XV-CCCC3333', 502);
    const foreign = await appendUserMessage(f.db, { repo: 'owner/repo', token: 't' }, {
      instanceId: other.instanceId, text: 'مرحبا', sourceMessageId: 'm-2',
    });
    assert.equal(foreign.appended, true);
    assert.ok(posts[1].includes(`/issues/${other.issueNumber}/comments`));
    const hisRows = await f.db`SELECT count(*)::int AS n FROM factory_request_messages WHERE request_id=${second.requestId}::uuid`;
    assert.equal(Number(hisRows[0].n), 1, 'his thread got nothing from the other owner');
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('a plain hello from an owner with an open request is conversation, not the create-bot flow', async () => {
  const f = await fixture();
  const posts = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    posts.push(String(url));
    return new Response(JSON.stringify({ id: 6002 }), { status: 201 });
  };
  try {
    // The fixture's copy already has an open, mirrored request.
    await f.make(1, 'XV-AAAA1111', 501);
    // His exact case: he typed a plain hello at 13:30 and got the create-bot
    // flow twice. It must reach the bridge once and be answered once.
    assert.equal(await handleOwnerConversation(f.db, { ownerTelegramId: 1, text: 'اهلا', sourceMessageId: 'hello-1' }), true);
    assert.equal(posts.length, 1);
    assert.ok(posts[0].includes('/comments'));
    assert.equal(shouldPromptCreateBot({ tookIt: true, ownsInstance: true }), false);
    const count = await f.db`SELECT count(*)::int AS n FROM factory_edit_requests WHERE owner_telegram_id=1`;
    assert.equal(Number(count[0].n), 1);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('the create-bot hint fires only for someone with no copy at all', () => {
  assert.equal(shouldPromptCreateBot({ tookIt: false, ownsInstance: true }), false);
  assert.equal(shouldPromptCreateBot({ tookIt: false, ownsInstance: false }), true);
  assert.equal(shouldPromptCreateBot({ tookIt: true, ownsInstance: false }), false);
});

test('the conversation entry point opens a request or continues the open one', async () => {
  const f = await fixture();
  const posts = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    posts.push(String(url));
    return new Response(JSON.stringify({ id: 6001 }), { status: 201 });
  };
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    await f.pg.query(`UPDATE factory_edit_requests SET status='completed' WHERE id=$1`, [a.requestId]);
    assert.equal(await handleOwnerConversation(f.db, { ownerTelegramId: 1, text: 'عايز أغير رسالة الترحيب', sourceMessageId: 'x1' }), true);
    assert.equal(posts.length, 0);
    // The outbox pass gives the new request its issue. Until it does, a message
    // has nowhere to be posted, so it is folded into the request text instead of
    // being dropped: the agent reads it in the issue body.
    const opened = await f.db`SELECT id, request_text FROM factory_edit_requests WHERE owner_telegram_id=1 AND status='pending' LIMIT 1`;
    const openedId = String(opened[0].id);
    assert.equal(await handleOwnerConversation(f.db, { ownerTelegramId: 1, text: 'وكمان أضيف زر', sourceMessageId: 'x0' }), true);
    assert.equal(posts.length, 0);
    const folded = await f.db`SELECT request_text FROM factory_edit_requests WHERE id=${openedId}::uuid`;
    assert.ok(String(folded[0].request_text).includes('وكمان أضيف زر'));
    await f.pg.query(`INSERT INTO factory_github_edit_outbox(request_id, status, issue_number) VALUES ($1,'sent',777)`, [openedId]);
    assert.equal(await handleOwnerConversation(f.db, { ownerTelegramId: 1, text: 'وكمان أضيف زر', sourceMessageId: 'x2' }), true);
    assert.equal(posts.length, 1);
    assert.ok(posts[0].includes('/comments'));
    assert.equal(await handleOwnerConversation(f.db, { ownerTelegramId: 1, text: 'رسالة تالتة', sourceMessageId: 'x3', instanceSwitchOff: async () => true }), false);
    assert.equal(posts.length, 1);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});
