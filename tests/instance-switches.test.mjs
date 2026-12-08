import { compiled } from './compiled-source.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';

const {
  ensureInstanceSwitchSchema,
  isValidSwitchKey,
  normalizeSwitchValue,
  switchIsOn,
  listInstanceSwitches,
  getInstanceSwitch,
  setInstanceSwitch,
  deleteInstanceSwitch,
  resolveInstanceByPublicCode,
  setSwitchForPublicCode,
} = await import(compiled('instance-switches.js'));
const { handleInstanceSwitchesRequest } = await import(compiled('instance-switches-handler.js'));
const { signServiceRequest } = await import(compiled('security.js'));
const { snapshotRequestOrigin, readTemplateVersion, resetTemplateVersionCache } = await import(compiled('template-version.js'));

// One database for the file: a PGlite per test is what made this suite get
// killed for memory. Each test gets its own pair of instances instead.
let shared = null;
async function sharedDb() {
  if (shared) return shared;
  const pg = new PGlite();
  await pg.exec(await readFile(new URL('../src/db/schema.sql', import.meta.url), 'utf8'));
  const db = async (strings, ...values) => {
    const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? '$' + (i + 1) : ''), '');
    return (await pg.query(text, values)).rows;
  };
  await ensureInstanceSwitchSchema(db);
  shared = { pg, db };
  return shared;
}

let sequence = 0;
async function fixture() {
  const { pg, db } = await sharedDb();
  sequence += 1;
  const ownerA = 1000 + sequence * 2;
  const ownerB = ownerA + 1;
  const first = randomUUID();
  const second = randomUUID();
  const codeA = `XV-A${String(sequence).padStart(7, '0')}`;
  const codeB = `XV-B${String(sequence).padStart(7, '0')}`;
  await pg.query('INSERT INTO factory_users(telegram_user_id) VALUES ($1), ($2)', [ownerA, ownerB]);
  const requestA = randomUUID();
  const requestB = randomUUID();
  await pg.query(`INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code, bot_username)
    VALUES ($1, $2, 'download', 'active', $3, $4, 'first_bot')`, [first, ownerA, requestA, codeA]);
  await pg.query(`INSERT INTO factory_instances(id, owner_telegram_id, template_key, status, request_id, public_code, bot_username)
    VALUES ($1, $2, 'download', 'active', $3, $4, 'second_bot')`, [second, ownerB, requestB, codeB]);
  return { pg, db, first, second, ownerA, codeA, codeB, requestA, requestB };
}

test('an instance with no switches reads as off, so its behavior is unchanged', async () => {
  const { db, first } = await fixture();
  assert.deepEqual(await listInstanceSwitches(db, first), {});
  assert.equal(await getInstanceSwitch(db, first, 'audio_quality_high'), null);
  assert.equal(switchIsOn(null), false);
  assert.equal(switchIsOn(undefined), false);
  assert.equal(switchIsOn(''), false);
  assert.equal(switchIsOn('off'), false);
  assert.equal(switchIsOn('on'), true);
});

test('a switch applies to the one instance it was set on', async () => {
  const { db, first, second } = await fixture();
  const stored = await setInstanceSwitch(db, { instanceId: first, key: 'audio_quality_high', value: 'on', updatedBy: 99 });
  assert.deepEqual(stored, { key: 'audio_quality_high', value: 'on' });
  assert.deepEqual(await listInstanceSwitches(db, first), { audio_quality_high: 'on' });
  assert.deepEqual(await listInstanceSwitches(db, second), {});
  assert.equal(switchIsOn(await getInstanceSwitch(db, second, 'audio_quality_high')), false);
});

test('switch keys and values are validated before they reach the database', async () => {
  const { db, first } = await fixture();
  assert.equal(isValidSwitchKey('audio_quality_high'), true);
  assert.equal(isValidSwitchKey('ab'), false);
  assert.equal(isValidSwitchKey('Audio'), false);
  assert.equal(isValidSwitchKey('has space'), false);
  assert.equal(isValidSwitchKey('1leading'), false);
  assert.equal(normalizeSwitchValue('on'), 'on');
  assert.equal(normalizeSwitchValue('   '), null);
  assert.equal(normalizeSwitchValue('line\nbreak'), null);
  assert.equal(normalizeSwitchValue('x'.repeat(201)), null);
  assert.equal(await setInstanceSwitch(db, { instanceId: first, key: 'Bad Key', value: 'on' }), null);
  assert.equal(await setInstanceSwitch(db, { instanceId: first, key: 'valid_key', value: 'a\nb' }), null);
  assert.deepEqual(await listInstanceSwitches(db, first), {});
});

test('setting the same key twice updates it instead of duplicating', async () => {
  const { db, first } = await fixture();
  await setInstanceSwitch(db, { instanceId: first, key: 'welcome_text_v2', value: 'on' });
  await setInstanceSwitch(db, { instanceId: first, key: 'welcome_text_v2', value: 'off' });
  assert.deepEqual(await listInstanceSwitches(db, first), { welcome_text_v2: 'off' });
});

test('deleting a switch returns the instance to the default behavior', async () => {
  const { db, first } = await fixture();
  await setInstanceSwitch(db, { instanceId: first, key: 'audio_quality_high', value: 'on' });
  assert.equal(await deleteInstanceSwitch(db, first, 'audio_quality_high'), true);
  assert.deepEqual(await listInstanceSwitches(db, first), {});
  assert.equal(await deleteInstanceSwitch(db, first, 'audio_quality_high'), false);
});

test('an instance cannot grow switches without bound', async () => {
  const { db, first } = await fixture();
  for (let index = 0; index < 25; index++) {
    const stored = await setInstanceSwitch(db, { instanceId: first, key: `switch_${index}`, value: 'on' });
    assert.ok(stored, `switch_${index} should be stored`);
  }
  assert.equal(await setInstanceSwitch(db, { instanceId: first, key: 'switch_overflow', value: 'on' }), null);
  assert.equal(Object.keys(await listInstanceSwitches(db, first)).length, 25);
});

test('the admin path resolves a public code to exactly one instance', async () => {
  const { db, first, second, codeA } = await fixture();
  assert.deepEqual(await resolveInstanceByPublicCode(db, codeA.toLowerCase()), { instanceId: first, templateKey: 'download' });
  const stored = await setSwitchForPublicCode(db, { publicCode: codeA, key: 'audio_quality_high', value: 'on', updatedBy: 7 });
  assert.equal(stored.instanceId, first);
  assert.equal(await resolveInstanceByPublicCode(db, 'XV-NOTREAL1'), null);
  assert.equal(await resolveInstanceByPublicCode(db, 'nonsense'), null);
  assert.deepEqual(await listInstanceSwitches(db, second), {});
});

test('the signed read endpoint refuses anything but a signed request for a real instance', async () => {
  process.env.FACTORY_SERVICE_SECRET = 'test-service-secret-that-is-long-enough-1234';
  const { db, first } = await fixture();
  await setInstanceSwitch(db, { instanceId: first, key: 'audio_quality_high', value: 'on' });
  const url = `/api/instance-switches?instance_id=${first}`;

  const anonymous = await handleInstanceSwitchesRequest({ method: 'GET', url, headers: {} }, db);
  assert.equal(anonymous.statusCode, 401);

  const signed = signServiceRequest('GET', '/api/instance-switches', '');
  const headers = { 'x-factory-timestamp': signed.timestamp, 'x-factory-signature': signed.signature };
  const ok = await handleInstanceSwitchesRequest({ method: 'GET', url, headers }, db);
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(JSON.parse(ok.body), { instance_id: first, switches: { audio_quality_high: 'on' } });

  const unknown = await handleInstanceSwitchesRequest({ method: 'GET', url: `/api/instance-switches?instance_id=${randomUUID()}`, headers }, db);
  assert.equal(unknown.statusCode, 404);

  const badId = await handleInstanceSwitchesRequest({ method: 'GET', url: '/api/instance-switches?instance_id=not-a-uuid', headers }, db);
  assert.equal(badId.statusCode, 400);

  const wrongMethod = await handleInstanceSwitchesRequest({ method: 'POST', url, headers }, db);
  assert.equal(wrongMethod.statusCode, 405);
});

test('the signed read endpoint resolves a provisioning request id to exactly one instance', async () => {
  process.env.FACTORY_SERVICE_SECRET = 'test-service-secret-that-is-long-enough-1234';
  const { db, first, second, requestA } = await fixture();
  await setInstanceSwitch(db, { instanceId: first, key: 'second_button', value: 'on' });
  const signed = signServiceRequest('GET', '/api/instance-switches', '');
  const headers = { 'x-factory-timestamp': signed.timestamp, 'x-factory-signature': signed.signature };

  const ok = await handleInstanceSwitchesRequest({ method: 'GET', url: `/api/instance-switches?request_id=${requestA}`, headers }, db);
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(JSON.parse(ok.body), { instance_id: first, switches: { second_button: 'on' } });

  const unknown = await handleInstanceSwitchesRequest({ method: 'GET', url: `/api/instance-switches?request_id=${randomUUID()}`, headers }, db);
  assert.equal(unknown.statusCode, 404);

  const malformed = await handleInstanceSwitchesRequest({ method: 'GET', url: '/api/instance-switches?request_id=not-a-uuid', headers }, db);
  assert.equal(malformed.statusCode, 400);

  const neither = await handleInstanceSwitchesRequest({ method: 'GET', url: '/api/instance-switches', headers }, db);
  assert.equal(neither.statusCode, 400);

  // The instance id wins when both are sent, so a request id can never pull
  // another instance's switches.
  const both = await handleInstanceSwitchesRequest({ method: 'GET', url: `/api/instance-switches?instance_id=${second}&request_id=${requestA}`, headers }, db);
  assert.equal(both.statusCode, 200);
  assert.deepEqual(JSON.parse(both.body), { instance_id: second, switches: {} });
});

test('the template version is read from the repository head and snapshotted onto the request', async () => {
  const { pg, db, first, ownerA } = await fixture();
  resetTemplateVersionCache();
  const calls = [];
  const fetcher = async (input) => {
    calls.push(String(input));
    return new Response(JSON.stringify({
      sha: 'a096b70dc00b52c760fe7a7d9850ea1d5a881089',
      commit: { committer: { date: '2026-11-27T08:04:48Z' } },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const version = await readTemplateVersion('download', fetcher);
  assert.equal(version.repo, 'atemmokhtar2-blip/download');
  assert.equal(version.commit, 'a096b70dc00b52c760fe7a7d9850ea1d5a881089');
  assert.equal(version.shortCommit, 'a096b70');
  assert.equal(version.committedAt, '2026-11-27T08:04:48.000Z');
  assert.ok(calls[0].startsWith('https://api.github.com/repos/atemmokhtar2-blip/download/commits/'));

  const requestId = randomUUID();
  await pg.query(`INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source)
    VALUES ($1, $2, $3, 'XV-AAAAAAAA', 'change the welcome text', 'pending', 'free')`, [requestId, first, ownerA]);
  assert.equal(await snapshotRequestOrigin(db, requestId, version), true);
  const rows = await db`SELECT scope, template_repo, template_commit, template_commit_at FROM factory_edit_requests WHERE id=${requestId}::uuid`;
  assert.equal(rows[0].scope, 'instance');
  assert.equal(rows[0].template_repo, 'atemmokhtar2-blip/download');
  assert.equal(rows[0].template_commit, 'a096b70dc00b52c760fe7a7d9850ea1d5a881089');
  assert.equal(new Date(rows[0].template_commit_at).toISOString(), '2026-11-27T08:04:48.000Z');
});

test('a failed version read leaves the request intact and records nothing', async () => {
  const { pg, db, first, ownerA } = await fixture();
  resetTemplateVersionCache();
  const failing = async () => new Response(JSON.stringify({ message: 'Not Found' }), { status: 404 });
  assert.equal(await readTemplateVersion('download', failing), null);

  const requestId = randomUUID();
  await pg.query(`INSERT INTO factory_edit_requests(id, instance_id, owner_telegram_id, public_code, request_text, status, payment_source)
    VALUES ($1, $2, $3, 'XV-AAAAAAAA', 'change the welcome text', 'pending', 'free')`, [requestId, first, ownerA]);
  assert.equal(await snapshotRequestOrigin(db, requestId, null), true);
  const rows = await db`SELECT scope, template_repo, template_commit FROM factory_edit_requests WHERE id=${requestId}::uuid`;
  assert.equal(rows[0].scope, 'instance');
  assert.equal(rows[0].template_repo, null);
  assert.equal(rows[0].template_commit, null);
});

test('the instance screen is byte-identical when no switch is on', async () => {
  const { buildManagedInstanceText } = await import(compiled('instance-screen.js'));
  const view = {
    heading: 'تم إنشاء نسختك بنجاح',
    botLabel: '@test_bot',
    code: 'XV-AAAAAAAA',
    statusLabel: 'نشطة',
    free: 2,
    paid: 0,
    resetLabel: 'تبدأ دورة الـ24 ساعة عند إرسال أول طلب جديد.',
    activeSwitches: [],
  };
  // Verbatim the text the screen produced before per-instance switches.
  const legacy = `<b>تم إنشاء نسختك بنجاح</b>\n\n<b>@test_bot</b>\n<code>XV-AAAAAAAA</code>\n\nالحالة: <b>نشطة</b>\n\n<b>إدارة نسختك</b>\nرصيد التعديل المجاني اليومي: <b>2/2</b>\nتبدأ دورة الـ24 ساعة عند إرسال أول طلب جديد.\nرصيد التعديلات المدفوعة: <b>0</b>\n\nالرصيد المجاني موحّد لكل نسخك، ولا ينتقل المتبقي منه للدورة التالية.`;
  assert.equal(buildManagedInstanceText(view), legacy);
  const withSwitch = buildManagedInstanceText({ ...view, activeSwitches: ['audio_quality_high'] });
  assert.equal(withSwitch, `${legacy}\n\n<b>تعديلات مفعّلة على نسختك</b>\n<code>audio_quality_high</code>`);
});
