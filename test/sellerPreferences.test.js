import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';

Object.assign(process.env, { NODE_ENV: 'development', DOTENV_CONFIG_PATH: '/dev/null', JWT_SECRET: randomUUID() });
const { app } = await import('../server.js');
const { signToken } = await import('../middleware/auth.js');
const { User } = mongoose.models;

test('seller help is enabled by default, private to each account and shared by its sessions', async t => {
  const port = Number(process.env.RELEASE_TEST_PORT);
  assert.ok(Number.isInteger(port) && port > 0 && port < 65536);
  await mongoose.connect('mongodb://127.0.0.1:' + port + '/help_' + randomUUID().replaceAll('-', ''));
  const server = await new Promise(resolve => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });
  async function prefs(id, body, status = 200) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/seller/preferences', {
      method: body ? 'PUT' : 'GET',
      headers: { 'Content-Type': 'application/json', ...(id && { Authorization: 'Bearer ' + signToken(id) }) },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status);
    if (status === 200) assert.match(response.headers.get('cache-control'), /no-store/);
    return response.json();
  }
  const a = await User.create({ email: 'a@example.test' });
  const b = await User.create({ email: 'b@example.test', googleId: 'test-google' });
  await prefs(null, undefined, 401);
  await prefs(null, { helpBot: false }, 401);
  assert.deepEqual(await prefs(a.id), { helpBot: true });
  await prefs(a.id, { helpBot: 'false' }, 400);
  await prefs(a.id, { helpBot: false, ownerId: b.id }, 400);
  await prefs(a.id, { helpBot: false });
  assert.deepEqual(await prefs(a.id), { helpBot: false });
  assert.deepEqual(await prefs(b.id), { helpBot: true });
  assert.equal((await User.findById(a.id)).sellerHelpEnabled, undefined);
  await prefs(a.id, { helpBot: true });
  assert.deepEqual(await prefs(a.id), { helpBot: true });
});
