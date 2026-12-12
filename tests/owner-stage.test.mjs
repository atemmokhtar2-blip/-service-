import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { compiled } from './compiled-source.mjs';

const { ownerStage, stageMarker } = await import(compiled('owner-stage.js'));
const { appendOwnerAnswer, ensureRequestBridgeSchema } = await import(compiled('request-bridge.js'));
const { ensureGitHubEditOutboxSchema } = await import(compiled('github-edit-intake.js'));
const { encryptToken } = await import(compiled('security.js'));

process.env.TOKEN_ENCRYPTION_KEY = 'a'.repeat(64);
process.env.FACTORY_BOT_TOKEN = '7654321098:AAF9xQzLmNoPqRsTuVwXyZaBcDeFgHiJkLm';

const VALIDATION = 'اكتب وصفًا من 20 إلى 2000 حرف';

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
  return { pg, db };
}

async function addInstance(pg, status = 'active') {
  const id = randomUUID();
  await pg.query(
    `INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code, encrypted_token, bot_username)
     VALUES ($1,1,'marayti',$2,$3,'XV-AAAA1111',$4,'testbot')`,
    [id, status, randomUUID(), encryptToken('7654321098:AAF9xQzLmNoPqRsTuVwXyZaBcDeFgHiJkLm')],
  );
  return id;
}

test('the owner stage is read from the factory state, per owner', async () => {
  const { pg, db } = await fixture();
  // Nothing started yet.
  assert.equal(await ownerStage(db, 1), 'choose');

  // Waiting for the BotFather token.
  await pg.query(`INSERT INTO factory_pending_actions(telegram_user_id, action, template_key) VALUES (1,'awaiting_token','marayti')`);
  assert.equal(await ownerStage(db, 1), 'awaiting_token');
  await pg.query('DELETE FROM factory_pending_actions');

  // An edit draft that has no description yet, then one that has.
  const instanceId = await addInstance(pg, 'active');
  await pg.query(`INSERT INTO factory_edit_drafts(telegram_user_id, instance_id) VALUES (1,$1)`, [instanceId]);
  assert.equal(await ownerStage(db, 1), 'describe_edit');
  await pg.query(`UPDATE factory_edit_drafts SET request_text='عايز أغير رسالة الترحيب' WHERE telegram_user_id=1`);
  assert.equal(await ownerStage(db, 1), 'confirm_edit');
  await pg.query('DELETE FROM factory_edit_drafts');

  // A copy being built, then one that answers.
  assert.equal(await ownerStage(db, 1), 'done');
  await pg.query(`UPDATE factory_instances SET status='provisioning' WHERE id=$1`, [instanceId]);
  assert.equal(await ownerStage(db, 1), 'provisioning');

  // A stage that cannot be read never throws: it is reported as unknown.
  assert.equal(await ownerStage(db, 0), null);
});

test('the owner stage travels on the message the bridge posts, and no format rule is sent', async () => {
  const { pg, db } = await fixture();
  const instanceId = await addInstance(pg, 'active');
  const requestId = randomUUID();
  await pg.query(
    `INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source)
     VALUES ($1,$2,1,'XV-AAAA1111','عايز أغير حاجة','pending','free')`,
    [requestId, instanceId],
  );
  await pg.query(`INSERT INTO factory_github_edit_outbox(request_id, issue_number) VALUES ($1, 7)`, [requestId]);

  assert.equal(await ownerStage(db, 1), 'request_open');
  const bodies = [];
  const fetcher = async (url, init = {}) => {
    bodies.push(String(init.body ?? ''));
    return new Response(JSON.stringify({ id: 4242 }), { status: 201, headers: { 'content-type': 'application/json' } });
  };

  const result = await appendOwnerAnswer(
    db,
    { repo: 'owner/repo', token: 'test-token' },
    { ownerTelegramId: 1, text: 'الرسالة دي قصيرة', sourceMessageId: '900' },
    fetcher,
  );
  assert.equal(result.appended, true);
  const comment = JSON.parse(bodies[0]).body;
  assert.match(comment, /<!-- xelvor-owner-stage:request_open -->/);
  assert.doesNotMatch(comment, new RegExp(VALIDATION));
  assert.equal(stageMarker(null), '');
});

test('the old length rule is gone from the bot source', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const hits = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (/\.(ts|js|json)$/.test(entry.name)) {
        const text = await readFile(path, 'utf8');
        if (text.includes(VALIDATION)) hits.push(path.slice(root.length));
      }
    }
  }
  await walk(join(root, 'src'));
  await walk(join(root, 'api'));
  assert.deepEqual(hits, [], `the validation message must never be sent again: ${hits.join(', ')}`);
});
