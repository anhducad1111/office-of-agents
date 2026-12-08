import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPairedUiUrl,
  isAllowedBridgeOrigin,
  isAuthorizedBridgeRequest,
  parseBridgeCliArgs,
} from '../../dist-server/server/bridgeAuth.js';

test('parseBridgeCliArgs handles --bridge, --token, --ui, --port, and --no-auth', () => {
  const auto = parseBridgeCliArgs(['--bridge', '--ui', 'https://my-rooms.vercel.app', '--port', '4400'], {});
  assert.equal(auto.bridgeMode, true);
  assert.equal(auto.port, 4400);
  assert.equal(auto.uiUrl, 'https://my-rooms.vercel.app');
  assert.ok(auto.token && auto.token.length === 32, 'Should auto-generate 32-char hex pairing token');
  assert.ok(auto.extraOrigins.includes('https://my-rooms.vercel.app'));

  const noAuth = parseBridgeCliArgs(['--bridge', '--no-auth'], {});
  assert.equal(noAuth.token, null);

  const plain = parseBridgeCliArgs([], {});
  assert.equal(plain.bridgeMode, false);
  assert.equal(plain.token, null);
  assert.equal(plain.port, 4310);
});

test('isAllowedBridgeOrigin permits localhost, *.vercel.app, and explicit origins while blocking others', () => {
  assert.equal(isAllowedBridgeOrigin(undefined), true);
  assert.equal(isAllowedBridgeOrigin('http://127.0.0.1:4310'), true);
  assert.equal(isAllowedBridgeOrigin('http://localhost:5173'), true);
  assert.equal(isAllowedBridgeOrigin('https://office-of-agents-abc.vercel.app'), true);
  assert.equal(isAllowedBridgeOrigin('https://studio.example.com', ['https://studio.example.com']), true);

  assert.equal(isAllowedBridgeOrigin('https://evil.example.com'), false);
  assert.equal(isAllowedBridgeOrigin('http://office-of-agents.vercel.app'), false);
  assert.equal(isAllowedBridgeOrigin('https://vercel.app.evil.com'), false);
});

test('isAuthorizedBridgeRequest validates Bearer header and ?token= query parameter safely', () => {
  const secret = '0123456789abcdef0123456789abcdef';
  assert.equal(isAuthorizedBridgeRequest(null, { headers: {}, url: '/api/snapshot' }), true);
  assert.equal(isAuthorizedBridgeRequest(secret, { headers: {}, url: '/api/snapshot' }), false);
  assert.equal(
    isAuthorizedBridgeRequest(secret, {
      headers: { authorization: `Bearer ${secret}` },
      url: '/api/snapshot',
    }),
    true
  );
  assert.equal(
    isAuthorizedBridgeRequest(secret, {
      headers: { authorization: 'Bearer wrong-token' },
      url: '/api/snapshot',
    }),
    false
  );
  assert.equal(
    isAuthorizedBridgeRequest(secret, {
      headers: {},
      url: `/ws?token=${secret}`,
    }),
    true
  );
});

test('buildPairedUiUrl places bridge URL and token strictly inside URL hash fragment', () => {
  const paired = buildPairedUiUrl('https://my-rooms.vercel.app', 'http://127.0.0.1:4310', 'secret123');
  const u = new URL(paired);
  assert.equal(u.search, '', 'Token must NEVER be placed in query string');
  const hashParams = new URLSearchParams(u.hash.slice(1));
  assert.equal(hashParams.get('bridge'), 'http://127.0.0.1:4310');
  assert.equal(hashParams.get('token'), 'secret123');
});
