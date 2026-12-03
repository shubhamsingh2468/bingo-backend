import test from 'node:test';
import assert from 'node:assert/strict';
import { getSuperAdminAccessKey, internalAccountEmail, isSuperAdminAccessKeyValid } from '../src/routes.js';

test('super admin access keys require an exact configured match', () => {
  assert.equal(isSuperAdminAccessKeyValid('correct-secret', 'correct-secret'), true);
  assert.equal(isSuperAdminAccessKeyValid('wrong-secret', 'correct-secret'), false);
  assert.equal(isSuperAdminAccessKeyValid('', 'correct-secret'), false);
  assert.equal(isSuperAdminAccessKeyValid('correct-secret', ''), false);
  assert.equal(isSuperAdminAccessKeyValid('correct-secret', undefined), false);
});

test('legacy admin access key is accepted only outside production during migration', () => {
  assert.equal(getSuperAdminAccessKey({ NODE_ENV: 'development', ADMIN_ACCESS_KEY: 'legacy' }), 'legacy');
  assert.equal(getSuperAdminAccessKey({ NODE_ENV: 'production', ADMIN_ACCESS_KEY: 'legacy' }), undefined);
  assert.equal(
    getSuperAdminAccessKey({ NODE_ENV: 'production', ADMIN_ACCESS_KEY: 'legacy', SUPER_ADMIN_ACCESS_KEY: 'super' }),
    'super',
  );
});

test('internal account emails are stable and unique per identity', () => {
  assert.equal(internalAccountEmail('account-1'), internalAccountEmail('account-1'));
  assert.notEqual(internalAccountEmail('account-1'), internalAccountEmail('account-2'));
  assert.match(internalAccountEmail('account-1'), /@accounts\.good-bingo\.invalid$/);
});
