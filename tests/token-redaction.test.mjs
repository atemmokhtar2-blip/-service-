import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { compiled } from './compiled-source.mjs';

const { sanitizeRequestText, countBotTokens, prepareDraftText, REDACTED_BOT_TOKEN } = await import(compiled('intake-gate.js'));
const {
  appendUserMessage, appendOwnerAnswer, openRequestFromMessage, ensureRequestBridgeSchema,
} = await import(compiled('request-bridge.js'));
const { encryptToken } = await import(compiled('security.js'));
const { ensureGitHubEditOutboxSchema } = await import(compiled('github-edit-intake.js'));

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
process.env.FACTORY_BOT_TOKEN = '7654321098:AAF9xQzLmNoPqRsTuVwXyZaBcDeFgHiJkLm';
process.env.GITHUB_EDIT_REQUESTS_ENABLED = 'true';
process.env.GITHUB_EDIT_REQUESTS_REPO = 'owner/repo';
process.env.GITHUB_EDIT_REQUESTS_TOKEN = 'test-token';
process.env.GITHUB_EDIT_REQUESTS_ACTIVATED_AFTER = '2026-12-01T00:00:00.000Z';

const TOKEN = '8123456789:AAHk3lMnOpQrStUvWxYz0123456789abcd';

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
    `INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code, encrypted_token)
     VALUES ($1,1,'marayti','active',$2,'XV-AAAA1111',$3)`,
    [instanceId, randomUUID(), encryptToken(TOKEN)],
  );
  const requestId = randomUUID();
  await pg.query(
    `INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source)
     VALUES ($1,$2,1,'XV-AAAA1111','طلب قديم','pending','free')`,
    [requestId, instanceId],
  );
  await pg.query(`INSERT INTO factory_github_edit_outbox(request_id, status, issue_number) VALUES ($1,'sent',55)`, [requestId]);
  return { pg, db, instanceId, requestId };
}

test('the token shape is recognised and replaced, and ordinary text is untouched', () => {
  const withToken = sanitizeRequestText(`عايز بوت جديد، والتوكن ${TOKEN} شكرا`);
  assert.equal(withToken.tokensRedacted, 1);
  assert.ok(withToken.text.includes(REDACTED_BOT_TOKEN));
  assert.ok(!withToken.text.includes('AAHk3lMnOpQrStUvWxYz0123456789abcd'));
  assert.ok(!withToken.text.includes('8123456789:'));
  assert.equal(countBotTokens(`x ${TOKEN} y`), 1);
  assert.equal(countBotTokens('رقمي 01012345678 ومبلغ 123456789012'), 0);
  const plain = sanitizeRequestText('ابعت 12345678901234567890123456789012345');
  assert.equal(plain.tokensRedacted, 0);
  assert.equal(plain.text, 'ابعت 12345678901234567890123456789012345');
});

test('a token typed in the conversation never reaches the issue comment or the stored row', async () => {
  const f = await fixture();
  const posted = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    posted.push({ url: String(url), body: init.body ? String(init.body) : '' });
    return new Response(JSON.stringify({ id: 4242 }), { status: 201 });
  };
  try {
    const result = await appendUserMessage(f.db, { repo: 'owner/repo', token: 'test-token' }, {
      instanceId: f.instanceId, text: `ده توكن البوت الجديد ${TOKEN} خليه سر`, sourceMessageId: 'm-1',
    });
    assert.equal(result.appended, true);
    assert.equal(posted.length, 1);
    const commentBody = JSON.parse(posted[0].body).body;
    assert.ok(!commentBody.includes('AAHk3lMnOpQrStUvWxYz0123456789abcd'), 'the comment must not carry the token');
    assert.ok(!commentBody.includes('8123456789:'), 'not even the id half');
    assert.ok(commentBody.includes(REDACTED_BOT_TOKEN));
    const rows = await f.db`SELECT body_text FROM factory_request_messages WHERE direction='user'`;
    assert.equal(rows.length, 1);
    assert.ok(!String(rows[0].body_text).includes('AAHk3lMnOpQrStUvWxYz0123456789abcd'));
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('a token in an owner answer or a new request is redacted too', async () => {
  const f = await fixture();
  const posted = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    posted.push(init.body ? String(init.body) : '');
    return new Response(JSON.stringify({ id: 4243 }), { status: 201 });
  };
  try {
    const answer = await appendOwnerAnswer(f.db, { repo: 'owner/repo', token: 'test-token' }, {
      ownerTelegramId: 1, text: `تمام، التوكن ${TOKEN}`, sourceMessageId: 'm-2',
    });
    assert.equal(answer.appended, true);
    assert.ok(!posted.join('\n').includes('AAHk3lMnOpQrStUvWxYz0123456789abcd'));

    await f.pg.query(`UPDATE factory_edit_requests SET status='completed' WHERE id=$1`, [f.requestId]);
    const opened = await openRequestFromMessage(f.db, { ownerTelegramId: 1, text: `بوت جديد بالتوكن ${TOKEN}` });
    assert.ok(opened);
    const row = await f.db`SELECT request_text FROM factory_edit_requests WHERE id=${opened.requestId}::uuid`;
    assert.ok(!String(row[0].request_text).includes('AAHk3lMnOpQrStUvWxYz0123456789abcd'));
    assert.ok(String(row[0].request_text).includes(REDACTED_BOT_TOKEN));
  } finally { globalThis.fetch = original; await f.pg.close(); }
});

test('a token pasted into an edit draft is redacted before it is stored or echoed', async () => {
  const prepared = prepareDraftText(`عايز أغير الترحيب، والتوكن ${TOKEN} متنساه`);
  assert.equal(prepared.tokensRedacted, 1);
  assert.ok(!prepared.text.includes('AAHk3lMnOpQrStUvWxYz0123456789abcd'));
  assert.ok(prepared.text.includes(REDACTED_BOT_TOKEN));
});
