import test from 'node:test';
import assert from 'node:assert/strict';
import { handleRequest, newSessionToken, sha256Hex, RelaySessions, LOGIN_RATE, LOGOUT_RATE } from '../relay/worker.mjs';

const ORIGIN = 'https://8ry8.github.io';
const TOKEN = 'test-only-relay-password-with-32-characters';
const KEY = 'test-only-server-key-not-a-real-google-key';
const OWNER_USER = 'test-owner';
const OWNER_PASS = 'test-only-owner-password-with-32-characters';
const VERSION = '1';
const input = { prompt: 'Edit this prompt, do not execute it.', modelClass: 'standard', outputTier: 'tier3', targetModel: 'standard-fast', citations: [] };
const generation = {
  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Improved prompt.' }] } }],
  modelVersion: 'gemini-test-version',
  responseId: 'test-response',
  usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 6 },
};
const upstreamOk = async () => Response.json(generation);
const upstreamStatus = async () => Response.json({ name: 'models/gemini-test', supportedGenerationMethods: ['generateContent'] });

// In-memory stand-in for the Durable Object's SQLite storage: same async
// get/put/delete semantics, including undefined for a missing key.
function mockStorage() {
  const map = new Map();
  return {
    map,
    async get(key) { return map.get(key); },
    async put(key, value) { map.set(key, structuredClone(value)); },
    async delete(key) { return map.delete(key); },
  };
}

function mockSessions() {
  const storage = mockStorage();
  const instance = new RelaySessions({ storage });
  return { storage, instance, binding: { idFromName: (name) => ({ name }), get: () => instance } };
}

function env(overrides = {}) {
  const sessions = mockSessions();
  return {
    GEMINI_API_KEY: KEY,
    RELAY_ACCESS_TOKEN: TOKEN,
    OWNER_USERNAME: OWNER_USER,
    OWNER_PASSWORD: OWNER_PASS,
    SESSION_CREDENTIAL_VERSION: VERSION,
    ALLOWED_ORIGIN: ORIGIN,
    GEMINI_MODEL: 'gemini-test',
    SESSIONS: sessions.binding,
    GEMINI_LIMITER: { limit: async () => ({ success: true }) },
    __sessions: sessions,
    // Tests that reuse one store across env() calls pass it explicitly.
    ...overrides,
  };
}

function request(path, options = {}) {
  const method = options.method ?? (path === '/api/status' ? 'GET' : 'POST');
  const withBody = method === 'POST' && path !== '/api/login' && path !== '/api/logout';
  return new Request(`https://pre-relay.example.workers.dev${path}`, {
    method,
    ...(withBody ? { body: JSON.stringify(input) } : {}),
    ...options,
    headers: {
      Origin: ORIGIN,
      ...(withBody ? { 'Content-Type': 'application/json' } : {}),
      ...options.headers,
    },
  });
}

function loginRequest(body, options = {}) {
  return new Request('https://pre-relay.example.workers.dev/api/login', {
    method: 'POST',
    body: JSON.stringify(body),
    ...options,
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json', ...options.headers },
  });
}

const validCredentials = { username: OWNER_USER, password: OWNER_PASS, relayPassword: TOKEN };

async function login(configuration, body = validCredentials, options = {}) {
  return handleRequest(loginRequest(body, options), configuration, upstreamStatus);
}

async function sessionTokenFor(configuration) {
  const response = await login(configuration);
  const text = await response.text();
  assert.equal(response.status, 200, `login failed: ${text}`);
  const { token } = JSON.parse(text);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  return token;
}

// Only session records count: rate-limit windows live in the same store.
function sessionRecordCount(store) {
  return [...store.map.keys()].filter((key) => key.startsWith('s:')).length;
}

function authed(path, token, options = {}) {
  return request(path, { ...options, headers: { Authorization: `Bearer ${token}`, ...options.headers } });
}

// ---------------------------------------------------------------- //
// Token generation, hashing, and Durable Object persistence
// ---------------------------------------------------------------- //

test('new session tokens are 43-char base64url with no padding and never repeat', () => {
  const tokens = new Set();
  for (let index = 0; index < 64; index++) {
    const token = newSessionToken();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(token.includes('='), false);
    tokens.add(token);
  }
  assert.equal(tokens.size, 64, 'tokens must be freshly random, not a counter');
});

test('login stores only a hash plus timestamp and fingerprint — never the raw token', async () => {
  const configuration = env();
  const token = await sessionTokenFor(configuration);
  const { storage } = configuration.__sessions;
  const keys = [...storage.map.keys()].filter((key) => key.startsWith('s:'));
  assert.equal(keys.length, 1, 'exactly one session record per sign-in');
  assert.match(keys[0], /^s:[0-9a-f]{64}$/, 'the key is a SHA-256 hex digest');
  assert.equal(keys[0], `s:${await sha256Hex(token)}`);
  const record = storage.map.get(keys[0]);
  assert.deepEqual(Object.keys(record).sort(), ['c', 'f'], 'only creation time and fingerprint');
  assert.equal(typeof record.c, 'number');
  assert.match(record.f, /^[0-9a-f]{64}$/);
  const dump = JSON.stringify([...storage.map.entries()]);
  assert.equal(dump.includes(token), false, 'raw token must not exist anywhere in storage');
  assert.equal(dump.includes(OWNER_PASS), false);
  assert.equal(dump.includes(OWNER_USER), false);
  assert.equal(dump.includes(TOKEN), false);
});

test('the same stored session authorizes status and refinement', async () => {
  const configuration = env();
  const token = await sessionTokenFor(configuration);
  const status = await handleRequest(authed('/api/status', token), configuration, upstreamStatus);
  assert.equal(status.status, 200);
  assert.deepEqual(await status.json(), { provider: 'Google Gemini', model: 'gemini-test', connected: true });
  const refine = await handleRequest(authed('/api/refine', token), configuration, upstreamOk);
  assert.equal(refine.status, 200);
  assert.equal((await refine.json()).text, 'Improved prompt.');
});

// ---------------------------------------------------------------- //
// Valid and invalid credential checks
// ---------------------------------------------------------------- //

test('every sign-in field is required and compared with one generic failure', async () => {
  const configuration = env();
  const cases = [
    { ...validCredentials, username: 'wrong-owner' },
    { ...validCredentials, username: '' },
    { ...validCredentials, password: 'wrong-owner-password-with-32-characters' },
    { ...validCredentials, password: 'too-short' },
    { ...validCredentials, relayPassword: 'wrong-relay-password-with-32-characters' },
    { ...validCredentials, relayPassword: KEY },
    { username: OWNER_USER, password: OWNER_PASS },
    { password: OWNER_PASS, relayPassword: TOKEN },
    { ...validCredentials, extra: 'field' },
    { ...validCredentials, relayPassword: `${TOKEN} ` },
    { ...validCredentials, username: `${OWNER_USER} ` },
  ];
  cases.forEach((body, index) => {
    // Distinct IPs: the login rate limit is real, and these eleven cases are
    // one test, not eleven sign-in attempts from one address.
    body.__ip = `198.51.100.${index + 1}`;
  });
  for (const body of cases) {
    const { __ip, ...credentials } = body;
    const response = await login(configuration, credentials, { headers: { 'CF-Connecting-IP': __ip } });
    assert.equal(response.status, 401, JSON.stringify(credentials).slice(0, 80));
    assert.equal((await response.json()).error, 'Login credentials are incorrect.', 'one generic message for every failure');
  }
  // No failed attempt created a session record.
  assert.equal(sessionRecordCount(configuration.__sessions.storage), 0);
});

test('malformed login bodies and content types never reach credential comparison', async () => {
  const configuration = env();
  const wrongType = await handleRequest(loginRequest(validCredentials, { headers: { 'Content-Type': 'text/plain' } }), configuration, upstreamStatus);
  assert.equal(wrongType.status, 415);
  const brokenJson = await handleRequest(new Request('https://pre-relay.example.workers.dev/api/login', {
    method: 'POST', body: '{', headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
  }), configuration, upstreamStatus);
  assert.equal(brokenJson.status, 400);
  assert.equal(sessionRecordCount(configuration.__sessions.storage), 0);
});

test('the relay access password alone never authorizes anything anymore', async () => {
  const configuration = env();
  // Legacy clients sent RELAY_ACCESS_TOKEN as the bearer; that now fails.
  for (const bearer of [TOKEN, KEY, '', 'Bearer ' + 'x'.repeat(43), 'Basic ' + TOKEN, 's'.repeat(42), 's'.repeat(44)]) {
    const response = await handleRequest(authed('/api/status', bearer.replace('Bearer ', '')), configuration, upstreamStatus);
    assert.equal(response.status, 401, `bearer ${bearer.slice(0, 12)}`);
    assert.match((await response.json()).error, /session is no longer valid/);
  }
  const bad = await handleRequest(authed('/api/refine', TOKEN), configuration, upstreamStatus);
  assert.equal(bad.status, 401);
});

// ---------------------------------------------------------------- //
// Rate-limiting thresholds and origin enforcement
// ---------------------------------------------------------------- //

test('login attempts are limited to five per window per IP, with a bounded Retry-After', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const configuration = env();
  const start = Date.now();
  for (let attempt = 1; attempt <= LOGIN_RATE.limit; attempt++) {
    const response = await login(configuration, { ...validCredentials, password: 'wrong-owner-password-with-32-characters' }, { headers: { 'CF-Connecting-IP': '203.0.113.7' } });
    assert.equal(response.status, 401, `attempt ${attempt} must be a normal credential failure`);
  }
  const blocked = await login(configuration, validCredentials, { headers: { 'CF-Connecting-IP': '203.0.113.7' } });
  assert.equal(blocked.status, 429);
  assert.match((await blocked.json()).error, /Too many sign-in attempts/);
  const retryAfter = Number(blocked.headers.get('Retry-After'));
  assert.ok(retryAfter >= 1 && retryAfter <= Math.ceil(LOGIN_RATE.windowMs / 1000), `Retry-After ${retryAfter}`);
  // A different IP has its own bucket and still succeeds.
  const otherIp = await login(configuration, validCredentials, { headers: { 'CF-Connecting-IP': '203.0.113.8' } });
  assert.equal(otherIp.status, 200);
  // After the window passes, the original IP is allowed again.
  t.mock.timers.setTime(start + LOGIN_RATE.windowMs + 1);
  const afterWindow = await login(configuration, { ...validCredentials, password: 'wrong-owner-password-with-32-characters' }, { headers: { 'CF-Connecting-IP': '203.0.113.7' } });
  assert.equal(afterWindow.status, 401, 'window expiry resets the counter');
});

test('logout attempts are limited separately from login', async () => {
  const configuration = env();
  const token = await sessionTokenFor(configuration);
  for (let attempt = 1; attempt <= LOGOUT_RATE.limit; attempt++) {
    const response = await handleRequest(authed('/api/logout', token), configuration, upstreamStatus);
    assert.equal(response.status, 204, `logout ${attempt}`);
  }
  const blocked = await handleRequest(authed('/api/logout', token), configuration, upstreamStatus);
  assert.equal(blocked.status, 429);
  assert.match((await blocked.json()).error, /Too many sign-out attempts/);
  // The window is per action: login still works while logout is blocked.
  const stillLogin = await login(configuration);
  assert.equal(stillLogin.status, 200);
});

test('login and logout are refused from any origin other than the exact allowed one', async () => {
  const configuration = env();
  for (const origin of ['', 'null', `${ORIGIN}/PRE1.5.1/`, `${ORIGIN}.evil.test`, 'https://evil.test']) {
    const loginResponse = await handleRequest(loginRequest(validCredentials, { headers: { Origin: origin } }), configuration, upstreamStatus);
    assert.equal(loginResponse.status, 403, `login origin ${origin}`);
    assert.equal(loginResponse.headers.get('Access-Control-Allow-Origin'), null);
    const token = await sessionTokenFor(env());
    const logoutResponse = await handleRequest(authed('/api/logout', token, { headers: { Origin: origin } }), configuration, upstreamStatus);
    assert.equal(logoutResponse.status, 403, `logout origin ${origin}`);
    assert.equal(logoutResponse.headers.get('Access-Control-Allow-Origin'), null);
  }
  // Preflight stays open to the allowed origin only, with no credentials.
  const preflight = await handleRequest(loginRequest(validCredentials, { method: 'OPTIONS' }), configuration, upstreamStatus);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), ORIGIN);
});

// ---------------------------------------------------------------- //
// Single-session logout and replay rejection
// ---------------------------------------------------------------- //

test('sign-out deletes the backend record; the same token is rejected afterwards', async () => {
  const configuration = env();
  const token = await sessionTokenFor(configuration);
  assert.equal((await handleRequest(authed('/api/status', token), configuration, upstreamStatus)).status, 200);

  const logout = await handleRequest(authed('/api/logout', token), configuration, upstreamStatus);
  assert.equal(logout.status, 204);
  assert.equal(await logout.text(), '');
  assert.equal(sessionRecordCount(configuration.__sessions.storage), 0, 'the record is deleted server-side');

  const replay = await handleRequest(authed('/api/status', token), configuration, upstreamStatus);
  assert.equal(replay.status, 401);
  assert.match((await replay.json()).error, /session is no longer valid/);
  const replayRefine = await handleRequest(authed('/api/refine', token), configuration, upstreamOk);
  assert.equal(replayRefine.status, 401);
  // Sign-out itself is idempotent and never a token-existence oracle.
  const again = await handleRequest(authed('/api/logout', token), configuration, upstreamStatus);
  assert.equal(again.status, 204);
  // A different session created after the logout is unaffected.
  const fresh = await sessionTokenFor(configuration);
  assert.equal((await handleRequest(authed('/api/status', fresh), configuration, upstreamStatus)).status, 200);
});

test('logout requires a well-formed bearer but does not reveal whether the session existed', async () => {
  const configuration = env();
  const missing = await handleRequest(request('/api/logout', { method: 'POST' }), configuration, upstreamStatus);
  assert.equal(missing.status, 401);
  assert.match((await missing.json()).error, /session token is required/);
  const garbage = await handleRequest(authed('/api/logout', 'not-a-session-token'), configuration, upstreamStatus);
  assert.equal(garbage.status, 401);
  const unknown = await handleRequest(authed('/api/logout', 'u'.repeat(43)), configuration, upstreamStatus);
  assert.equal(unknown.status, 204, 'a well-formed but unknown token is an idempotent no-op');
});

// ---------------------------------------------------------------- //
// Global session invalidation upon credential/fingerprint rotation
// ---------------------------------------------------------------- //

test('rotating any credential invalidates every existing session on its next check', async () => {
  const configuration = env();
  const token = await sessionTokenFor(configuration);
  assert.equal((await handleRequest(authed('/api/status', token), configuration, upstreamStatus)).status, 200);

  const rotations = [
    { OWNER_PASSWORD: 'rotated-owner-password-with-32-characters' },
    { OWNER_USERNAME: 'rotated-owner' },
    { RELAY_ACCESS_TOKEN: 'rotated-relay-password-with-32-characters' },
    { SESSION_CREDENTIAL_VERSION: '2' },
  ];
  for (const rotation of rotations) {
    const rotated = env({ ...rotation, SESSIONS: configuration.SESSIONS, __sessions: configuration.__sessions });
    const response = await handleRequest(authed('/api/status', token), rotated, upstreamStatus);
    assert.equal(response.status, 401, `rotation ${Object.keys(rotation)[0]}`);
    assert.match((await response.json()).error, /session is no longer valid/);
    // The record still exists — revocation is by fingerprint, not deletion —
    // and comes back only if the exact old credentials are restored.
    assert.equal(sessionRecordCount(configuration.__sessions.storage), 1);
  }
  // Restoring the original fingerprint makes the same token valid again: the
  // store never saw the raw token, only the fingerprint it was born under.
  const restored = await handleRequest(authed('/api/status', token), configuration, upstreamStatus);
  assert.equal(restored.status, 200);
});

test('a brand-new session after rotation is authorized under the new fingerprint', async () => {
  const configuration = env();
  await sessionTokenFor(configuration);
  const rotated = env({ SESSION_CREDENTIAL_VERSION: '2', SESSIONS: configuration.SESSIONS, __sessions: configuration.__sessions });
  const fresh = await sessionTokenFor(rotated);
  assert.equal((await handleRequest(authed('/api/status', fresh), rotated, upstreamStatus)).status, 200);
  assert.equal((await handleRequest(authed('/api/status', fresh), configuration, upstreamStatus)).status, 401,
    'the old fingerprint no longer matches the same token');
});

// ---------------------------------------------------------------- //
// Fail-closed configuration and store availability
// ---------------------------------------------------------------- //

test('missing owner credentials, version var, or session binding fail closed before any endpoint', async () => {
  const brokenEnvs = [
    env({ OWNER_USERNAME: '' }),
    env({ OWNER_USERNAME: undefined }),
    env({ OWNER_PASSWORD: '' }),
    env({ OWNER_PASSWORD: TOKEN }),
    env({ OWNER_PASSWORD: KEY }),
    env({ SESSION_CREDENTIAL_VERSION: '' }),
    env({ SESSION_CREDENTIAL_VERSION: undefined }),
    env({ SESSIONS: undefined }),
    env({ SESSIONS: {} }),
  ];
  for (const configuration of brokenEnvs) {
    for (const path of ['/api/login', '/api/logout', '/api/status']) {
      const response = await handleRequest(path === '/api/login' ? loginRequest(validCredentials) : authed(path, 's'.repeat(43)), configuration, upstreamStatus);
      assert.equal(response.status, 503, `${path} must fail closed`);
      assert.match((await response.json()).error, /setup is incomplete/);
    }
  }
});

test('a throwing session store fails closed with a generic 503, never an open request', async () => {
  const configuration = env({
    SESSIONS: { idFromName: () => ({}), get: () => ({ getSession: async () => { throw new Error('storage offline'); }, createSession: async () => { throw new Error('storage offline'); }, rateCheck: async () => { throw new Error('storage offline'); }, deleteSession: async () => { throw new Error('storage offline'); } }) },
  });
  const loginResponse = await login(configuration);
  assert.equal(loginResponse.status, 503);
  assert.match((await loginResponse.json()).error, /session store is unavailable/);
  const statusResponse = await handleRequest(authed('/api/status', 's'.repeat(43)), configuration, upstreamStatus);
  assert.equal(statusResponse.status, 503);
  const logoutResponse = await handleRequest(authed('/api/logout', 's'.repeat(43)), configuration, upstreamStatus);
  assert.equal(logoutResponse.status, 503);
});

test('login and logout use the fixed endpoint allowlist, methods, and bounded bodies', async () => {
  const configuration = env();
  assert.equal((await handleRequest(request('/api/login', { method: 'GET' }), configuration, upstreamStatus)).status, 405);
  assert.equal((await handleRequest(request('/api/logout', { method: 'GET' }), configuration, upstreamStatus)).status, 405);
  assert.equal((await handleRequest(request('/api/status', { method: 'POST', body: '{}' }), configuration, upstreamStatus)).status, 405);
  assert.equal((await handleRequest(request('/api/anything'), configuration, upstreamStatus)).status, 404);
  // Oversized login bodies are rejected before parsing.
  const oversized = await handleRequest(new Request('https://pre-relay.example.workers.dev/api/login', {
    method: 'POST',
    body: JSON.stringify({ username: OWNER_USER, password: OWNER_PASS, relayPassword: TOKEN, pad: 'x'.repeat(9_000) }),
    headers: { Origin: ORIGIN, 'Content-Type': 'application/json' },
  }), configuration, upstreamStatus);
  assert.equal(oversized.status, 413);
});

test('login responses never echo credentials and stay out of caches and URLs', async () => {
  const configuration = env();
  const response = await login(configuration);
  assert.equal(response.status, 200);
  const text = await response.text();
  for (const secret of [OWNER_PASS, OWNER_USER, TOKEN, KEY]) assert.equal(text.includes(secret), false);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed), ['token'], 'the only field is the opaque session token');
  assert.match(parsed.token, /^[A-Za-z0-9_-]{43}$/);
  // A failed sign-in echoes nothing of what was submitted.
  const echoed = await login(configuration, { ...validCredentials, password: 'wrong-owner-password-with-32-characters' });
  assert.equal(echoed.status, 401);
  assert.equal((await echoed.text()).includes('wrong-owner-password'), false);
});
