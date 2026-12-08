// S-0 acceptance test for this repo: nothing a visitor can download holds a server secret.
// Netlify publishes the repo root, and the build command writes config.js from environment
// variables, so both the files and that command are checked. Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import handler from '../netlify/functions/consulting-ai.mjs';

const root = new URL('../', import.meta.url);
const read = (name) => readFileSync(new URL(name, root), 'utf8');
const served = readdirSync(root).filter((name) => /\.(html|js|toml|md|sql)$/.test(name));

test('test_no_service_key_in_client_bundle: the build writes only the two public Supabase values into config.js', () => {
  const command = read('netlify.toml').match(/^\s*command\s*=\s*(.*)$/m)[1];
  assert.deepEqual([...new Set(command.match(/\$\{?[A-Za-z_]+/g))].sort(), ['$SUPABASE_KEY', '$SUPABASE_URL']);
  for (const name of ['config.js', 'config.example.js']) assert.doesNotMatch(read(name), /GEMINI|ADMIN_PIN/, name);
});

test('test_no_service_key_in_client_bundle: no served file holds a key or calls the model from the browser', () => {
  assert.ok(served.includes('consulting_student.html'));
  const secrets = [
    /AIza[0-9A-Za-z_-]{35}/, // Google API key
    /sb_secret_[A-Za-z0-9_-]{8,}/, // Supabase secret key
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /sk-[A-Za-z0-9_-]{20,}/, // OpenAI- and Anthropic-style keys
  ];
  for (const name of served) {
    const text = read(name);
    for (const pattern of secrets) assert.doesNotMatch(text, pattern, name);
    // A Supabase JWT is public only when its role is anon.
    for (const jwt of text.match(/eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g) || [])
      assert.equal(JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString()).role, 'anon', name);
    if (name.endsWith('.html')) assert.doesNotMatch(text, /generativelanguage\.googleapis\.com|GEMINI_KEY|ADMIN_PIN/, name);
  }
});

// The function that now holds the key: who may call it, and that the key never comes back.
const KEY = 'test-gemini-key-not-real';
const ENV = { SUPABASE_URL: 'https://sb.test', SUPABASE_KEY: 'anon-test', GEMINI_KEY: KEY };
const call = (init = {}) => handler(new Request('https://crm.test/.netlify/functions/consulting-ai', {
  method: 'POST', headers: { Authorization: 'Bearer user-jwt', 'Content-Type': 'application/json' },
  body: JSON.stringify({ prompt: 'Summarise.' }), ...init,
}));
// Stands in for Supabase and Gemini; records every outgoing request.
function backend({ user = { id: 'u-1' }, admins = [{ id: 'u-1' }], gemini = { status: 200, body: { candidates: [{ content: { parts: [{ text: 'Hello' }, { text: 'there' }] } }] } } } = {}) {
  const seen = [];
  globalThis.fetch = async (url, init = {}) => {
    seen.push({ url: String(url), init });
    if (String(url).endsWith('/auth/v1/user')) return Response.json(user ?? {}, { status: user ? 200 : 401 });
    if (String(url).includes('/rest/v1/admins')) return Response.json(admins);
    return Response.json(gemini.body, { status: gemini.status });
  };
  return seen;
}

test('test_no_service_key_in_client_bundle: the AI function', async (t) => {
  const realFetch = globalThis.fetch;
  const realEnv = { ...process.env };
  t.beforeEach(() => Object.assign(process.env, ENV));
  t.afterEach(() => { globalThis.fetch = realFetch; for (const k of Object.keys(ENV)) delete process.env[k]; Object.assign(process.env, realEnv); });

  await t.test('an admin gets text; the key goes to Google in a header and never to the caller', async () => {
    const seen = backend();
    const res = await call();
    const body = await res.text();
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(body), { text: 'Hello\nthere' });
    assert.ok(!body.includes(KEY) && ![...res.headers].join().includes(KEY));
    assert.deepEqual(seen.map((r) => r.url), [
      'https://sb.test/auth/v1/user',
      'https://sb.test/rest/v1/admins?id=eq.u-1&select=id',
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent',
    ]);
    assert.equal(seen[0].init.headers.Authorization, 'Bearer user-jwt');
    assert.equal(seen[2].init.headers['x-goog-api-key'], KEY);
    assert.deepEqual(JSON.parse(seen[2].init.body), { contents: [{ parts: [{ text: 'Summarise.' }] }] });
  });

  await t.test('no token, a bad token, or a user who is not an admin never reaches the model', async () => {
    for (const [status, setup, init] of [
      [401, {}, { headers: {} }],
      [401, { user: null }, {}],
      [403, { admins: [] }, {}],
      [403, { admins: { message: 'JWT expired' } }, {}],
    ]) {
      const seen = backend(setup);
      const res = await call(init);
      assert.equal(res.status, status);
      assert.deepEqual(Object.keys(await res.json()), ['error']);
      assert.ok(!seen.some((r) => r.url.includes('googleapis')), `status ${status} called the model`);
    }
  });

  await t.test('GET, an empty or oversized prompt, and a missing key are refused', async () => {
    backend();
    assert.equal((await handler(new Request('https://crm.test/x'))).status, 405);
    assert.equal((await call({ body: JSON.stringify({ prompt: ' ' }) })).status, 400);
    assert.equal((await call({ body: JSON.stringify({ prompt: 'x'.repeat(200_001) }) })).status, 400);
    assert.equal((await call({ body: 'not json' })).status, 400);
    delete process.env.GEMINI_KEY;
    assert.equal((await call()).status, 500);
  });

  await t.test("the model's error text is passed on with the key removed", async () => {
    backend({ gemini: { status: 400, body: { error: { message: `API key ${KEY} is not valid` } } } });
    const res = await call();
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: 'API key [key] is not valid' });
    globalThis.fetch = async (url) => { if (String(url).includes('googleapis')) throw new Error('timeout'); return Response.json(String(url).includes('admins') ? [{ id: 'u-1' }] : { id: 'u-1' }); };
    assert.equal((await call()).status, 502);
  });
});
