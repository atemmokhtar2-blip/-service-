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
