import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { compiled } from './compiled-source.mjs';

const { ensureAdminSendSchema, claimAdminSend, recordAdminSend, readAdminSend } = await import(compiled('admin-send-store.js'));

function adapter(pg) {
  return async (strings, ...values) => {
    const text = strings.reduce((s, part, i) => s + part + (i < values.length ? '$' + (i + 1) : ''), '');
    return (await pg.query(text, values)).rows;
  };
}

test('one idempotency key sends once, and the second caller gets the first outcome', async () => {
  const pg = new PGlite();
  const db = adapter(pg);
  await ensureAdminSendSchema(db);
  assert.equal(await claimAdminSend(db, { key: 'reply:abc:1', owner: 7607143228 }), true);
  assert.equal(await claimAdminSend(db, { key: 'reply:abc:1', owner: 7607143228 }), false, 'the second claim must lose');
  await recordAdminSend(db, { key: 'reply:abc:1', delivered: true, messageId: 4711, error: null, ms: 220 });
  const row = await readAdminSend(db, 'reply:abc:1');
  assert.equal(row.delivered, true);
  assert.equal(Number(row.telegram_message_id), 4711);
  assert.equal(Number(row.duration_ms), 220);
  // A different key is a different send.
  assert.equal(await claimAdminSend(db, { key: 'reply:abc:2', owner: 7607143228 }), true);
  await pg.close();
});

test('a failed send is recorded as not delivered, so a duplicate does not claim success', async () => {
  const pg = new PGlite();
  const db = adapter(pg);
  await ensureAdminSendSchema(db);
  await claimAdminSend(db, { key: 'reply:def:1', owner: 1 });
  await recordAdminSend(db, { key: 'reply:def:1', delivered: false, messageId: null, error: 'send_failed', ms: 12 });
  const row = await readAdminSend(db, 'reply:def:1');
  assert.equal(row.delivered, false);
  assert.equal(row.error, 'send_failed');
  assert.equal(await claimAdminSend(db, { key: 'reply:def:1', owner: 1 }), false);
  await pg.close();
});

test('the schema creates cleanly twice', async () => {
  const pg = new PGlite();
  const db = adapter(pg);
  await ensureAdminSendSchema(db);
  await ensureAdminSendSchema(db);
  await pg.close();
});

test('the direct send and the drain share one reply row, so only one of them sends', async () => {
  const { claimReplyDelivery, finishReplyDelivery } = await import(compiled('admin-send-store.js'));
  const pg = new PGlite();
  const db = adapter(pg);
  await pg.exec(await readFile(new URL('../src/db/schema.sql', import.meta.url), 'utf8'));
  await ensureAdminSendSchema(db);
  const requestId = '11111111-1111-4111-8111-111111111111';
  await pg.query('INSERT INTO factory_users(telegram_user_id) VALUES (1)');
  const instanceId = '22222222-2222-4222-8222-222222222222';
  await pg.query(`INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code)
    VALUES ($1,1,'marayti','active',$2,'XV-AAAA1111')`, [instanceId, requestId]);
  await pg.query(`INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source)
    VALUES ($1,$2,1,'XV-AAAA1111','طلب','pending','free')`, [requestId, instanceId]);

  const key = 'gh:900123';
  const first = await claimReplyDelivery(db, { requestId, sourceKey: key, text: 'رد', commentId: 900123 });
  assert.equal(first.owned, true);
  await finishReplyDelivery(db, { messageRowId: first.messageRowId, delivered: true, error: null });

  const recorded = await db`INSERT INTO factory_request_messages(request_id, direction, source_key, issue_comment_id, body_text, delivery_status)
    VALUES (${requestId}::uuid,'agent',${key},900123,'رد','pending') ON CONFLICT (source_key) DO NOTHING RETURNING id`;
  assert.equal(recorded.length, 0, 'the drain finds nothing new to deliver');

  const second = await claimReplyDelivery(db, { requestId, sourceKey: key, text: 'رد', commentId: 900123 });
  assert.equal(second.owned, false);
  assert.equal(second.state, 'sent');

  const pendingKey = 'gh:900124';
  const drainFirst = await db`INSERT INTO factory_request_messages(request_id, direction, source_key, issue_comment_id, body_text, delivery_status)
    VALUES (${requestId}::uuid,'agent',${pendingKey},900124,'رد','pending') RETURNING id`;
  assert.equal(drainFirst.length, 1);
  const takeover = await claimReplyDelivery(db, { requestId, sourceKey: pendingKey, text: 'رد', commentId: 900124 });
  assert.equal(takeover.owned, true, 'the direct path takes a pending row instead of sending a second message');
  await pg.close();
});
