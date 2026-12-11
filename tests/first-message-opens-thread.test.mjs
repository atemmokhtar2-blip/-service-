import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { compiled } from './compiled-source.mjs';

const { handleOwnerConversation, appendOwnerAnswer, ensureRequestBridgeSchema, agentReplyMarker, processRequestBridge } =
  await import(compiled('request-bridge.js'));
const { processGitHubEditOutbox, ensureGitHubEditOutboxSchema } = await import(compiled('github-edit-intake.js'));
const { encryptToken } = await import(compiled('security.js'));
const { buildManagedInstanceText } = await import(compiled('instance-screen.js'));

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
process.env.FACTORY_BOT_TOKEN = '7654321098:AAF9xQzLmNoPqRsTuVwXyZaBcDeFgHiJkLm';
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
  await pg.query('INSERT INTO factory_users(telegram_user_id) VALUES (1)');
  const instanceId = randomUUID();
  await pg.query(
    `INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code, encrypted_token, bot_username)
     VALUES ($1,1,'marayti','active',$2,'XV-AAAA1111',$3,'testbot')`,
    [instanceId, randomUUID(), encryptToken('7654321098:AAF9xQzLmNoPqRsTuVwXyZaBcDeFgHiJkLm')],
  );
  return { pg, db, instanceId };
}

test('the instance screen no longer offers the old edit button', () => {
  const text = buildManagedInstanceText({
    heading: 'تم إنشاء نسختك بنجاح', botLabel: '@testbot', code: 'XV-AAAA1111', statusLabel: 'نشطة', activeSwitches: [],
  });
  assert.doesNotMatch(text, /تعديل على نسختك/);
});

test('a known owner with no open request: one message opens the thread, an issue is created, the reply comes back once', async () => {
  const f = await fixture();
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const body = init.body ? String(init.body) : '';
    calls.push({ target, body });
    if (/\/repos\/[^/]+\/[^/]+$/.test(target)) {
      return new Response(JSON.stringify({ private: true, full_name: 'owner/repo', default_branch: 'main' }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (target.includes('/issues') && init.method === 'POST' && !target.includes('/comments')) {
      return new Response(JSON.stringify({ number: 77, html_url: 'https://github.com/owner/repo/issues/77' }), { status: 201 });
    }
    if (target.includes('/comments') && init.method === 'POST') {
      return new Response(JSON.stringify({ id: 555 }), { status: 201 });
    }
    if (target.includes('/comments')) {
      return new Response(JSON.stringify([
        { id: 556, body: `${agentReplyMarker(String(f.requestId))}\nأهلاً، استلمت رسالتك.`, created_at: '2026-12-11T18:00:00Z' },
      ]), { status: 200, headers: { 'content-type': 'application/json', etag: '"e1"' } });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  try {
    const opened = await handleOwnerConversation(f.db, { ownerTelegramId: 1, text: 'عايز أضيف ميزة للبوت', sourceMessageId: 'm-1' });
    assert.equal(opened, true, 'the message must be taken as conversation, not refused');
    const requests = await f.db`SELECT id, status, request_text FROM factory_edit_requests WHERE owner_telegram_id=1`;
    assert.equal(requests.length, 1);
    assert.equal(requests[0].status, 'pending');
    f.requestId = String(requests[0].id);

    const second = await appendOwnerAnswer(f.db, { repo: 'owner/repo', token: 't' }, {
      ownerTelegramId: 1, text: 'وكمان عايز أغير رسالة الترحيب', sourceMessageId: 'm-2',
    });
    assert.equal(second.appended, true);
    const folded = await f.db`SELECT request_text FROM factory_edit_requests WHERE id=${f.requestId}::uuid`;
    assert.ok(String(folded[0].request_text).includes('وكمان عايز أغير رسالة الترحيب'), 'the words are kept in the request');

    const outbox = await processGitHubEditOutbox(f.db, {
      repo: 'owner/repo', token: 't', activatedAfter: new Date('2026-12-01T00:00:00Z'),
    });
    const rows = await f.db`SELECT status, attempts, last_error FROM factory_github_edit_outbox`;
    assert.ok(outbox.sent >= 1, `the issue was created (result=${JSON.stringify(outbox)} outbox=${JSON.stringify(rows)})`);
    const linked = await f.db`SELECT issue_number FROM factory_github_edit_outbox WHERE request_id=${f.requestId}::uuid`;
    assert.equal(Number(linked[0].issue_number), 77);

    const first = await processRequestBridge(f.db, { repo: 'owner/repo', token: 't' });
    assert.equal(first.delivered, 1);
    const again = await processRequestBridge(f.db, { repo: 'owner/repo', token: 't' });
    assert.equal(again.delivered, 0);
    const telegram = calls.filter((call) => call.target.includes('api.telegram.org'));
    assert.equal(telegram.length, 1, 'one message in, one reply out');
  } finally { globalThis.fetch = original; await f.pg.close(); }
});
