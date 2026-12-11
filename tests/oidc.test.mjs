import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { compiled } from './compiled-source.mjs';

const { verifyGitHubActionsToken, GITHUB_OIDC_ISSUER } = await import(compiled('oidc.js'));

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-key', alg: 'RS256' };
const jwks = async () => [jwk];

function makeToken(claims = {}, kid = 'test-key') {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iss: GITHUB_OIDC_ISSUER,
    aud: 'factory-bridge',
    repository: 'atemmokhtar2-blip/-service-',
    exp: Math.floor(Date.now() / 1000) + 300,
    ...claims,
  })).toString('base64url');
  const signer = createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(privateKey).toString('base64url')}`;
}

test('a token signed by GitHub for this repository passes', async () => {
  assert.equal(await verifyGitHubActionsToken(makeToken(), { jwks }), true);
});

test('the requests repo may drain the bridge too, and nothing else may', async () => {
  assert.equal(await verifyGitHubActionsToken(makeToken({ repository: 'atemmokhtar2-blip/Aat-EDIT-REQUESTS' }), { jwks }), true);
  assert.equal(await verifyGitHubActionsToken(makeToken({ repository: 'atemmokhtar2-blip/-service-' }), { jwks }), true);
  assert.equal(await verifyGitHubActionsToken(makeToken({ repository: 'atemmokhtar2-blip/Aat-EDIT-REQUESTS-fork' }), { jwks }), false);
  // A pinned single repository still refuses the other one.
  assert.equal(await verifyGitHubActionsToken(makeToken({ repository: 'atemmokhtar2-blip/Aat-EDIT-REQUESTS' }), { jwks, repository: 'atemmokhtar2-blip/-service-' }), false);
});

test('a token for another repository, audience, issuer or time is refused', async () => {
  assert.equal(await verifyGitHubActionsToken(makeToken({ repository: 'someone/else' }), { jwks }), false);
  assert.equal(await verifyGitHubActionsToken(makeToken({ aud: 'something-else' }), { jwks }), false);
  assert.equal(await verifyGitHubActionsToken(makeToken({ iss: 'https://evil.test' }), { jwks }), false);
  assert.equal(await verifyGitHubActionsToken(makeToken({ exp: Math.floor(Date.now() / 1000) - 60 }), { jwks }), false);
});

test('a tampered payload or an unknown key is refused', async () => {
  const token = makeToken();
  const [header, , signature] = token.split('.');
  const forged = Buffer.from(JSON.stringify({ iss: GITHUB_OIDC_ISSUER, aud: 'factory-bridge', repository: 'atemmokhtar2-blip/-service-', exp: Math.floor(Date.now() / 1000) + 300, extra: 'x' })).toString('base64url');
  assert.equal(await verifyGitHubActionsToken(`${header}.${forged}.${signature}`, { jwks }), false);
  assert.equal(await verifyGitHubActionsToken(makeToken({}, 'other-key'), { jwks }), false);
});

test('junk is refused without throwing', async () => {
  for (const value of [undefined, null, '', 'a.b.c', 'x'.repeat(5000), 42]) {
    assert.equal(await verifyGitHubActionsToken(value, { jwks }), false);
  }
  const failing = async () => { throw new Error('jwks down'); };
  assert.equal(await verifyGitHubActionsToken(makeToken(), { jwks: failing }), false);
});
