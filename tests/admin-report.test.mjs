import test from 'node:test';
import assert from 'node:assert/strict';
import { compiled } from './compiled-source.mjs';

const { buildInstanceReport, collectTemplateHealth, isAdminOwner, templateOrigin } = await import(compiled('admin-report.js'));

const row = {
  owner_telegram_id: 112233,
  public_code: 'XV-6BEAD17F719BA64E116F88B6',
  template_key: 'marayti',
  bot_username: 'gdyddcyycbot',
  status: 'active',
  created_at: '2026-12-01T10:00:00.000Z',
  updated_at: '2026-12-01T10:00:00.000Z',
  last_message_at: '2026-12-11T16:20:00.000Z',
  last_request_at: '2026-12-11T11:45:00.000Z',
};

test('the report answers which copies exist, in what state, and when last touched', () => {
  const [report] = buildInstanceReport([row], { marayti: { url: 'https://marayti.example', status: 200, ms: 140, ok: true } });
  assert.equal(report.public_code, 'XV-6BEAD17F719BA64E116F88B6');
  assert.equal(report.template, 'marayti');
  assert.equal(report.bot_username, 'gdyddcyycbot');
  assert.equal(report.status, 'active');
  assert.equal(report.created_at, '2026-12-01T10:00:00.000Z');
  assert.equal(report.last_activity, '2026-12-11T16:20:00.000Z', 'the newest of instance, request and message times');
  assert.deepEqual(report.health, { status: 200, ms: 140, ok: true });
  assert.equal(report.url, 'https://marayti.example');
});

test('a 404 at the root still counts as the deployment answering', () => {
  const [report] = buildInstanceReport([row], { marayti: { url: 'https://marayti.example', status: 404, ms: 90, ok: true } });
  assert.equal(report.health.status, 404);
  assert.equal(report.health.ok, true, 'it answered, so the app is up');
});

test('a copy whose app does not answer says so instead of looking healthy', () => {
  const [report] = buildInstanceReport([row], { marayti: { url: 'https://marayti.example', status: null, ms: 5000, ok: false, error: 'ENETUNREACH' } });
  assert.equal(report.health.ok, false);
  assert.equal(report.health.status, null);
  assert.equal(report.health.error, 'ENETUNREACH');
  // A template that was never checked is not reported as healthy either.
  const [unchecked] = buildInstanceReport([row], {});
  assert.equal(unchecked.health.ok, false);
  assert.equal(unchecked.health.error, 'not_checked');
  assert.equal(unchecked.url, null);
});

test('the report carries no token or secret field, whatever the row holds', () => {
  const leaky = { ...row, encrypted_token: 'v1:abc', bot_token: '123:secret', owner_chat_id: 112233 };
  const [report] = buildInstanceReport([leaky], {});
  const text = JSON.stringify(report);
  assert.doesNotMatch(text, /v1:abc|123:secret/);
  assert.deepEqual(Object.keys(report).sort(), [
    'bot_username', 'created_at', 'error', 'health', 'last_activity', 'owner', 'public_code', 'status', 'template', 'template_title', 'url',
  ].sort());
});

test('admin scope comes from the ids the factory already treats as admin', () => {
  const env = { FACTORY_ADMIN_IDS: ' 111 , 222 ' };
  assert.equal(isAdminOwner(222, env), true);
  assert.equal(isAdminOwner('111', env), true);
  assert.equal(isAdminOwner(333, env), false);
  assert.equal(isAdminOwner('', env), false);
  assert.equal(isAdminOwner(111, {}), false, 'no admin list means nobody is admin');
});

test('a template URL is read from the env var the registry names, origin only', () => {
  const env = { MARAYTI_PROVISION_URL: 'https://marayti-bot.vercel.app/api/provision?x=1' };
  assert.equal(templateOrigin('marayti', env), 'https://marayti-bot.vercel.app');
  assert.equal(templateOrigin('marayti', {}), null);
  assert.equal(templateOrigin('marayti', { MARAYTI_PROVISION_URL: 'not a url' }), null);
});

test('health is checked once per template and shared by every copy of it', async () => {
  const calls = [];
  const fetcher = async (url) => { calls.push(String(url)); return new Response('{}', { status: 200 }); };
  const health = await collectTemplateHealth(['marayti', 'marayti', 'download'], fetcher, {
    MARAYTI_PROVISION_URL: 'https://marayti.vercel.app/api/provision',
    DOWNLOAD_PROVISION_URL: 'https://download.up.railway.app/api/provision',
  });
  assert.equal(calls.length, 2, 'two templates, two checks, not three');
  assert.equal(health.marayti.ok, true);
  assert.equal(health.marayti.url, 'https://marayti.vercel.app');
  assert.equal(health.download.ok, true);
});
