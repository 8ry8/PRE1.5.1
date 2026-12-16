import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
// The relay's own server budget, so the client's timeout can be pinned against
// it: the browser must always outlive the Worker to report its real message.
import { PROVIDER_TIMEOUT_MS } from '../relay/worker.mjs';

const bundle = await build({ entryPoints: ['src/ai/gemini.ts'], bundle: true, write: false, format: 'esm', platform: 'node', target: 'es2022' });
const { GeminiRelay, normalizeRelayUrl, loginToRelay, RelayHttpError } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const URL_BASE = 'https://pre-gemini-relay.example.workers.dev';
const TOKEN = 'test-only-relay-password-with-32-characters';
const OWNER_USER = 'test-owner';
const OWNER_PASS = 'test-only-owner-password-with-32-characters';
const SESSION = 's'.repeat(43);
const input = { prompt: 'Edit this draft.', modelClass: 'standard', outputTier: 'tier3', targetModel: 'standard-fast', citations: [] };
const status = { provider: 'Google Gemini', model: 'gemini-test', connected: true };
const credentials = { username: OWNER_USER, password: OWNER_PASS, relayPassword: TOKEN };

function mockClient(reply) {
  const calls = [];
  const client = new GeminiRelay(URL_BASE, SESSION, async (...args) => {
    calls.push(args);
    return typeof reply === 'function' ? reply(...args) : Response.json(reply);
  });
  return { client, calls };
}

test('relay URL requires HTTPS and cannot carry credentials or API paths', () => {
  assert.equal(normalizeRelayUrl(` ${URL_BASE}/ `), URL_BASE);
  for (const url of ['not a URL', '/api', 'http://example.com', 'https://user:pass@example.com', `${URL_BASE}/api/refine`, `${URL_BASE}/?key=secret`, `${URL_BASE}/#secret`, 'https://generativelanguage.googleapis.com']) {
    assert.throws(() => normalizeRelayUrl(url));
  }
});

test('anything but a minted session token is rejected before any network request', () => {
  for (const token of ['', 'short', 'has spaces '.repeat(5), 'AIza' + 'x'.repeat(35), 'x'.repeat(44), 'x'.repeat(42), 's'.repeat(42) + '!', `${SESSION}=`]) {
    assert.throws(() => new GeminiRelay(URL_BASE, token), /session token/);
  }
});

test('sign-in posts all three credentials in the body — never the URL — and stores only the token', async () => {
  const calls = [];
  const session = await loginToRelay(URL_BASE, credentials, async (...args) => {
    calls.push(args);
    return Response.json({ token: SESSION });
  });
  assert.deepEqual(session, { url: URL_BASE, sessionToken: SESSION });
  assert.equal(calls.length, 1);
  const [url, options] = calls[0];
  assert.equal(url, `${URL_BASE}/api/login`);
  assert.equal(url.includes(OWNER_PASS), false);
  assert.equal(url.includes(TOKEN), false);
  assert.equal(url.includes(OWNER_USER), false);
  assert.equal(options.method, 'POST');
  assert.equal(options.headers['Content-Type'], 'application/json');
  assert.equal(options.headers.Authorization, undefined, 'sign-in carries no bearer yet');
  assert.deepEqual(JSON.parse(options.body), credentials);
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  assert.equal(options.referrerPolicy, 'no-referrer');
  assert.equal(options.cache, 'no-store');
  assert.ok(options.signal, 'sign-in is bounded by a timeout');
});

test('client-side credential checks explain the mistake without a network request', async () => {
  const calls = [];
  const fetcher = async (...args) => { calls.push(args); return Response.json({ token: SESSION }); };
  await assert.rejects(loginToRelay(URL_BASE, { ...credentials, password: 'AIza' + 'x'.repeat(35) }, fetcher), /looks like a Google API key/);
  await assert.rejects(loginToRelay(URL_BASE, { ...credentials, relayPassword: 'AIza' + 'x'.repeat(35) }, fetcher), /looks like a Google API key/);
  await assert.rejects(loginToRelay(URL_BASE, { ...credentials, password: 'short' }, fetcher), /32–256/);
  await assert.rejects(loginToRelay(URL_BASE, { ...credentials, username: '' }, fetcher), /OWNER_USERNAME/);
  await assert.rejects(loginToRelay(URL_BASE, { ...credentials, relayPassword: `${TOKEN} ` }, fetcher), /RELAY_ACCESS_TOKEN/);
  await assert.rejects(loginToRelay('not a URL', credentials, fetcher), /Worker URL/);
  assert.equal(calls.length, 0, 'no request leaves the browser for a malformed credential');
});

test('rejected sign-in reports the status and the server message without echoing secrets', async () => {
  const calls = [];
  await assert.rejects(loginToRelay(URL_BASE, credentials, async (...args) => {
    calls.push(args);
    return Response.json({ error: 'Login credentials are incorrect.' }, { status: 401 });
  }), (error) => {
    assert.ok(error instanceof RelayHttpError);
    assert.equal(error.status, 401);
    assert.match(error.message, /Login credentials are incorrect/);
    return true;
  });
  assert.equal(calls.length, 1);
  // A relay that echoes a submitted password gets it redacted.
  await assert.rejects(loginToRelay(URL_BASE, credentials, () => Response.json({ error: `Echo: ${OWNER_PASS} ${TOKEN}` }, { status: 400 })), (error) => {
    assert.equal(error.message.includes(OWNER_PASS), false);
    assert.equal(error.message.includes(TOKEN), false);
    return true;
  });
  // Network and non-JSON failures stay actionable and distinct from 401.
  await assert.rejects(loginToRelay(URL_BASE, credentials, () => { throw new Error('private network details'); }), /Could not reach the relay to sign in/);
  await assert.rejects(loginToRelay(URL_BASE, credentials, () => new Response('<html>not a relay</html>')), /did not return relay JSON/);
  await assert.rejects(loginToRelay(URL_BASE, credentials, () => Response.json({ token: 'too-short' })), /invalid session token/);
});

test('connection testing authenticates with the session token, not a password', async () => {
  const { client, calls } = mockClient(status);
  assert.deepEqual(await client.testConnection(), status);
  const [url, options] = calls[0];
  assert.equal(url, `${URL_BASE}/api/status`);
  assert.equal(options.method, 'GET');
  assert.equal(options.headers.Authorization, `Bearer ${SESSION}`);
  assert.equal(options.body, undefined);
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  assert.equal(options.referrerPolicy, 'no-referrer');
  assert.equal(options.cache, 'no-store');
  assert.equal(JSON.stringify(client).includes(SESSION), false, 'private session token must not be enumerable');
  assert.equal(calls.length, 1);
});

test('sign-out revokes exactly this session and surfaces honest failures', async () => {
  const { client, calls } = mockClient(() => new Response(null, { status: 204 }));
  await client.logout();
  assert.equal(calls.length, 1);
  const [url, options] = calls[0];
  assert.equal(url, `${URL_BASE}/api/logout`);
  assert.equal(options.method, 'POST');
  assert.equal(options.headers.Authorization, `Bearer ${SESSION}`);
  assert.equal(options.body, undefined);
  // A network failure rejects: the caller must not claim server-side revocation.
  const offline = mockClient(() => { throw new Error('network down'); });
  await assert.rejects(offline.client.logout(), /Could not reach the relay/);
  // A rejected token is reported with its status so callers can distinguish
  // "already gone" from "could not confirm".
  const rejected = mockClient(() => Response.json({ error: 'A session token is required to sign out.' }, { status: 401 }));
  await assert.rejects(rejected.client.logout(), (error) => error instanceof RelayHttpError && error.status === 401);
});

test('refinement sends only the contract and validates returned metadata', async () => {
  const { client, calls } = mockClient({ ...status, text: 'Revised prompt', inputTokens: 13, outputTokens: 8, requestId: 'test-response', secret: 'ignored' });
  const result = await client.refine(input);
  assert.deepEqual(JSON.parse(calls[0][1].body), input);
  assert.equal(calls[0][0], `${URL_BASE}/api/refine`);
  assert.equal(calls[0][1].method, 'POST');
  assert.equal(calls[0][1].headers['Content-Type'], 'application/json');
  assert.equal(calls[0][1].headers.Authorization, `Bearer ${SESSION}`);
  assert.deepEqual(result, { provider: 'Google Gemini', model: 'gemini-test', text: 'Revised prompt', inputTokens: 13, outputTokens: 8, requestId: 'test-response' });
});

test('blank and oversized drafts never leave the browser', async () => {
  const { client, calls } = mockClient({});
  await assert.rejects(client.refine({ ...input, prompt: ' ' }), /non-empty draft/);
  await assert.rejects(client.refine({ ...input, prompt: 'x'.repeat(40_001) }), /40,000/);
  assert.equal(calls.length, 0);
});

test('invalid, empty, and wrong-provider replies are not accepted as successful calls', async () => {
  for (const reply of [null, {}, { ...status, connected: false }, { ...status, provider: 'unknown' }, { ...status, model: '' }]) {
    await assert.rejects(mockClient(reply).client.testConnection(), /Unexpected connection response/);
  }
  for (const reply of [null, {}, { ...status, text: ' ' }, { ...status, text: 'x'.repeat(96_001) }, { ...status, text: 'ok', model: null }]) {
    await assert.rejects(mockClient(reply).client.refine(input), /invalid refinement/);
  }
});

test('invalid usage is dropped rather than saved as trustworthy counts', async () => {
  const { client } = mockClient({ ...status, text: 'Prompt', inputTokens: -1, outputTokens: '5', requestId: {} });
  const result = await client.refine(input);
  assert.equal(result.inputTokens, undefined);
  assert.equal(result.outputTokens, undefined);
  assert.equal(result.requestId, undefined);
});

test('network, CORS, non-JSON and HTTP failures are actionable and never retried', async () => {
  for (const [reply, expected] of [
    [() => { throw new Error('private network details'); }, /Could not reach the relay/],
    [() => new Response('<html>not a relay</html>'), /did not return relay JSON/],
    [() => Response.json({ error: 'Your session is no longer valid. Sign in again.' }, { status: 401 }), /session is no longer valid/],
    [() => Response.json({ error: 'Gemini quota reached.' }, { status: 429 }), /quota reached/],
    [() => Response.json({}, { status: 503 }), /failed \(503\)/],
  ]) {
    const { client, calls } = mockClient(reply);
    await assert.rejects(client.testConnection(), expected);
    assert.equal(calls.length, 1);
  }
});

test('a rejected session carries its 401 so callers can tell it from an outage', async () => {
  const { client } = mockClient(() => Response.json({ error: 'Your session is no longer valid. Sign in again.' }, { status: 401 }));
  await assert.rejects(client.testConnection(), (error) => error instanceof RelayHttpError && error.status === 401);
  const { client: offline } = mockClient(() => { throw new Error('offline'); });
  await assert.rejects(offline.testConnection(), (error) => !(error instanceof RelayHttpError));
});

test('a relay cannot echo the token into an error notice', async () => {
  const { client } = mockClient(() => Response.json({ error: `Echo: ${SESSION}` }, { status: 400 }));
  await assert.rejects(client.testConnection(), (error) => !error.message.includes(SESSION) && error.message.includes('[redacted]'));
});

test('browser timeout aborts and does not automatically retry', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, calls } = mockClient((_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  const pending = client.testConnection();
  // Still inside the browser's own limit, but past the relay's entire server
  // budget (one attempt plus a fallback, which share that budget). The client
  // must not have given up yet: it has to outlive the Worker so it can report
  // the relay's real message instead of a bare abort.
  t.mock.timers.tick(PROVIDER_TIMEOUT_MS);
  assert.equal(calls[0][1].signal.aborted, false, "the browser must outlive the relay's server budget");
  // The client aborts at 210s: exactly the 30s margin over the relay's 180s.
  t.mock.timers.tick(210_000 - PROVIDER_TIMEOUT_MS);
  await assert.rejects(pending, /timed out.*no automatic retry/i);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][1].signal.aborted, true);
});

test('browser timeout also covers a stalled response body', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, calls } = mockClient((_url, options) => new Response(new ReadableStream({
    start(controller) { options.signal.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true }); },
  })));
  const pending = client.testConnection();
  await Promise.resolve();
  t.mock.timers.tick(210_000);
  await assert.rejects(pending, /timed out.*no automatic retry/i);
});
