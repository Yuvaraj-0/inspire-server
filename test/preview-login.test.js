import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

process.env.JWT_SECRET = randomUUID();
const { previewRequest } = await import('../scripts/preview-login.mjs');
const { protect, signToken } = await import('../middleware/auth.js');
const env = {
  NODE_ENV: 'development', LOCAL_PREVIEW_LOGIN: 'true', LOCAL_OWNER_PASSWORD_ONLY: 'true',
  DOTENV_CONFIG_PATH: '.env.preview.local', BIND_HOST: '127.0.0.1', PORT: '3001',
  CLIENT_BASE_URL: 'http://localhost:8080', MONGODB_URI: 'mongodb://127.0.0.1:27288/inspire_preview',
};
const db = { host: '127.0.0.1', port: 27288, name: 'inspire_preview' };
function request(headers = {}) {
  return {
    headers: { host: 'localhost:3001', origin: env.CLIENT_BASE_URL, ...headers },
    get(name) { return this.headers[name]; },
    socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' },
  };
}

test('preview sessions require a direct local browser and the isolated preview database', () => {
  assert.equal(previewRequest(request(), env, db), true);
  for (const change of [
    { NODE_ENV: 'staging' }, { NODE_ENV: 'production' }, { LOCAL_PREVIEW_LOGIN: 'false' },
    { RENDER: 'true' }, { VERCEL: '1' }, { BIND_HOST: '0.0.0.0' },
    { DOTENV_CONFIG_PATH: '.env' }, { MONGODB_URI: 'mongodb://127.0.0.1:27288/another' },
  ]) assert.equal(previewRequest(request(), { ...env, ...change }, db), false);
  for (const change of [{ host: 'db' }, { port: 27017 }, { name: 'inspire_staging' }])
    assert.equal(previewRequest(request(), env, { ...db, ...change }), false);
  for (const headers of [
    { origin: undefined }, { origin: 'https://example.org' }, { host: 'example.org' },
    { 'x-forwarded-for': '127.0.0.1' }, { forwarded: 'for=127.0.0.1' },
    { 'x-forwarded-host': 'localhost:3001' }, { 'cf-connecting-ip': '127.0.0.1' },
  ]) assert.equal(previewRequest(request(headers), env, db), false);
  const remote = request();
  remote.socket.remoteAddress = '192.0.2.1';
  assert.equal(previewRequest(remote, env, db), false);
});

test('preview tokens cannot be reused on a normal server, even with the same signing key', async () => {
  const token = signToken('000000000000000000000001', 0, 'local-preview');
  for (const locals of [{}, { previewRequest: () => false }]) {
    const req = { ...request({ authorization: 'Bearer ' + token }), app: { locals } };
    const response = { status(code) { this.code = code; return this; }, json() {} };
    await protect(req, response, () => assert.fail('Session was accepted'));
    assert.equal(response.code, 401);
    assert.equal(req.user, undefined);
  }
});
