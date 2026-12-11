import test from 'node:test';
import assert from 'node:assert/strict';
import { compiled } from './compiled-source.mjs';

const { buildTelegramCall, factoryWebhookUrl, isTelegramAdminAction, webhookChangeAllowed, TELEGRAM_ADMIN_ACTIONS } = await import(compiled('admin-actions.js'));

test('only the four named actions are accepted', () => {
  for (const action of TELEGRAM_ADMIN_ACTIONS) assert.equal(isTelegramAdminAction(action), true);
  for (const value of ['sendMessage', 'getUpdates', 'deleteMessage', '', null, 42, {}]) {
    assert.equal(isTelegramAdminAction(value), false);
  }
});

test('setWebhook can only point at the factory endpoint, whatever a caller passes', () => {
  const call = buildTelegramCall('setWebhook', 'TOKEN', { publicBaseUrl: 'https://bot-factory-gamma.vercel.app/', webhookSecret: 's3cret' });
  assert.equal(call.method, 'POST');
  assert.equal(call.body.url, 'https://bot-factory-gamma.vercel.app/api/webhook');
  assert.equal(call.body.secret_token, 's3cret');
  // Nothing in the signature takes a URL from the caller, so there is no path
  // by which a bot could be pointed somewhere else.
  assert.equal(buildTelegramCall.length, 3);
  assert.throws(() => buildTelegramCall('setWebhook', 'TOKEN', { publicBaseUrl: '', webhookSecret: 's3cret' }), /public_base_url_not_configured/);
  assert.throws(() => buildTelegramCall('setWebhook', 'TOKEN', { publicBaseUrl: 'http://insecure.example', webhookSecret: 's3cret' }), /public_base_url_not_configured/);
  assert.throws(() => buildTelegramCall('setWebhook', 'TOKEN', { publicBaseUrl: 'https://bot-factory-gamma.vercel.app', webhookSecret: '' }), /webhook_secret_not_configured/);
});

test('the read-only calls are plain GETs and deleteWebhook keeps pending updates', () => {
  const me = buildTelegramCall('getMe', 'TOKEN', {});
  assert.equal(me.method, 'GET');
  assert.equal(me.url, 'https://api.telegram.org/botTOKEN/getMe');
  const info = buildTelegramCall('getWebhookInfo', 'TOKEN', {});
  assert.equal(info.url, 'https://api.telegram.org/botTOKEN/getWebhookInfo');
  const del = buildTelegramCall('deleteWebhook', 'TOKEN', {});
  assert.equal(del.method, 'POST');
  assert.equal(del.body.drop_pending_updates, false);
});

test('a base URL is only usable when it is https', () => {
  assert.equal(factoryWebhookUrl('https://a.example'), 'https://a.example/api/webhook');
  assert.equal(factoryWebhookUrl('https://a.example///'), 'https://a.example/api/webhook');
  assert.equal(factoryWebhookUrl('http://a.example'), null);
  assert.equal(factoryWebhookUrl(''), null);
  assert.equal(factoryWebhookUrl(undefined), null);
});

test('a working webhook is never moved, only repaired when missing', () => {
  const target = 'https://bot-factory-gamma.vercel.app/api/webhook';
  assert.deepEqual(webhookChangeAllowed('https://marayti-x.vercel.app/api/managed/9240995009/webhook', target),
    { allowed: false, reason: 'webhook_points_elsewhere' });
  assert.equal(webhookChangeAllowed(target, target).allowed, true);
  assert.equal(webhookChangeAllowed('', target).allowed, true);
  assert.equal(webhookChangeAllowed(null, target).allowed, true);
});
