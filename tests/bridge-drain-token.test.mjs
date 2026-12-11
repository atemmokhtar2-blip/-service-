import test from 'node:test';
import assert from 'node:assert/strict';
import { compiled } from './compiled-source.mjs';

const { matchesDrainToken } = await import(compiled('drain-auth.js'));

test('the drain token must match exactly and an unset one authorizes nobody', () => {
  const token = 'a'.repeat(64);
  assert.equal(matchesDrainToken(token, token), true);
  assert.equal(matchesDrainToken(token, 'a'.repeat(63) + 'b'), false);
  assert.equal(matchesDrainToken(token, 'a'.repeat(63)), false);
  assert.equal(matchesDrainToken(token, ''), false);
  assert.equal(matchesDrainToken(token, undefined), false);
  assert.equal(matchesDrainToken('', ''), false);
  assert.equal(matchesDrainToken('short', 'short'), false, 'a short value is never a usable token');
});
