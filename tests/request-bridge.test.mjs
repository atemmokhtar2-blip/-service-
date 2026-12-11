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
  appendUserMessage,
  ensureRequestBridgeSchema,
  parseAgentReply,
  parseUserMessage,
  processRequestBridge,
  recordAgentReply,
  userMessageMarker,
} = await import(compiled('request-bridge.js'));
const { encryptToken } = await import(compiled('security.js'));
const { ensureGitHubEditOutboxSchema } = await import(compiled('github-edit-intake.js'));

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
const BOT_TOKEN = '7654321098:AAF9xQzLmNoPqRsTuVwXyZaBcDeFgHiJkLm';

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

test('an agent reply reaches the customer chat once, through their own bot', async () => {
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
    assert.ok(telegram[0].target.includes(`/bot${BOT_TOKEN}/sendMessage`));
    assert.equal(telegram[0].body.chat_id, 501);
    assert.ok(telegram[0].body.text.includes('رسالة الترحيب'));

    // A second pass has nothing new to record and never re-sends.
    const second = await processRequestBridge(f.db, config);
    assert.equal(second.recorded, 0);
    assert.equal(second.delivered, 0);
    assert.equal(calls.filter((call) => call.target.includes('api.telegram.org')).length, 1);
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('a request with no recorded chat id is skipped once, never guessed and never retried', async () => {
  const f = await fixture();
  const calls = [];
  const original = globalThis.fetch;
  try {
    const a = await f.make(1, 'XV-AAAA1111', 501);
    await f.pg.query('UPDATE factory_edit_requests SET owner_chat_id=NULL WHERE id=$1', [a.requestId]);
    globalThis.fetch = async (url, init = {}) => {
      const target = String(url);
      calls.push(target);
      if (target.includes('api.github.com')) {
        return new Response(JSON.stringify([
          { id: 9200, body: `${agentReplyMarker(a.requestId)}\nرد قديم`, created_at: '2026-12-11T09:20:00Z' },
        ]), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    };
    const config = { repo: 'owner/repo', token: 'test-token' };
    const first = await processRequestBridge(f.db, config);
    assert.equal(first.recorded, 1);
    assert.equal(calls.filter((call) => call.includes('api.telegram.org')).length, 0, 'nothing is sent to a guessed chat');
    const rows = await f.db`SELECT delivery_status, attempts, last_error FROM factory_request_messages WHERE direction='agent'`;
    assert.equal(rows[0].delivery_status, 'skipped');
    assert.equal(Number(rows[0].attempts), 1);
    assert.equal(rows[0].last_error, 'no_owner_chat');
    // A later pass neither re-sends it nor keeps trying.
    await processRequestBridge(f.db, config);
    assert.equal(calls.filter((call) => call.includes('api.telegram.org')).length, 0);
    const after = await f.db`SELECT delivery_status, attempts FROM factory_request_messages WHERE direction='agent'`;
    assert.equal(after[0].delivery_status, 'skipped');
    assert.equal(Number(after[0].attempts), 1);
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
