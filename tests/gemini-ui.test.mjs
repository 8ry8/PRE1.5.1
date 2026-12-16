import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { webcrypto } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { JSDOM } from 'jsdom';
import { handleRequest, RelaySessions } from '../relay/worker.mjs';

const bundled = await build({
  entryPoints: ['src/main.ts'], bundle: true, write: false, format: 'iife', target: 'es2022',
  loader: { '.css': 'empty' }, external: ['pdfjs-dist/*'],
  plugins: [{ name: 'raw-markdown', setup(build) {
    build.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')), namespace: 'raw-markdown' }));
    build.onLoad({ filter: /.*/, namespace: 'raw-markdown' }, async (args) => ({ contents: await readFile(args.path, 'utf8'), loader: 'text' }));
  } }],
});
const source = bundled.outputFiles[0].text;
const ORIGIN = 'https://8ry8.github.io';
const RELAY_URL = 'https://pre-gemini-relay.example.workers.dev';
const TOKEN = 'test-only-relay-password-with-32-characters';
const KEY = 'test-only-server-key-not-a-real-google-key';
const OWNER_USER = 'test-owner';
const OWNER_PASS = 'test-only-owner-password-with-32-characters';
const WORKSPACE_KEY = 'pre-v1-5-1-project';
const RELAY_URL_KEY = 'pre-gemini-relay-url';
const SESSION_KEY = 'pre-gemini-relay-session';
const RESPONSE_TEXT = 'Improved prompt. <img src="x" onerror="alert(1)">';
const tick = () => new Promise((resolve) => setImmediate(resolve));
async function settle() { await tick(); await tick(); }
async function waitUntil(condition, description) {
  const deadline = Date.now() + 2_000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(5);
  }
}

// One mock Durable Object store shared by every app instance a test opens,
// so a reload sees the session its predecessor created — exactly like the
// real single SESSIONS object behind the Worker.
function newSessions() {
  const map = new Map();
  const storage = {
    map,
    async get(key) { return map.get(key); },
    async put(key, value) { map.set(key, structuredClone(value)); },
    async delete(key) { return map.delete(key); },
  };
  return { map, binding: { idFromName: (name) => ({ name }), get: () => new RelaySessions({ storage }) } };
}

async function openApp(t, options = {}) {
  const saved = options.saved ?? {};
  const sessions = options.sessions ?? newSessions();
  let offline = options.offline ?? false;
  const dom = new JSDOM('<div id="app"></div>', { url: `${ORIGIN}/PRE1.5.1/`, runScripts: 'outside-only', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const { window } = dom;
  window.AbortController = AbortController;
  window.TextEncoder = TextEncoder;
  Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle });
  for (const [key, value] of Object.entries(saved)) window.localStorage.setItem(key, value);
  const calls = [];
  const upstream = [];
  let generate = async () => Response.json({
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: RESPONSE_TEXT }] } }],
    modelVersion: 'gemini-test-version', usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 10 },
  });
  window.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (offline) throw new Error('network partition');
    return handleRequest(new Request(url, { ...options, headers: { ...options.headers, Origin: ORIGIN } }), {
      GEMINI_API_KEY: KEY, RELAY_ACCESS_TOKEN: TOKEN,
      OWNER_USERNAME: OWNER_USER, OWNER_PASSWORD: OWNER_PASS, SESSION_CREDENTIAL_VERSION: '1',
      ALLOWED_ORIGIN: ORIGIN, GEMINI_MODEL: 'gemini-test',
      SESSIONS: sessions.binding,
      GEMINI_LIMITER: { limit: async () => ({ success: true }) },
    }, async (url, options) => {
      upstream.push({ url, options });
      return options.method === 'GET' ? Response.json({ supportedGenerationMethods: ['generateContent'] }) : generate();
    });
  };
  window.eval(source);
  await settle();
  const element = (selector) => {
    const found = window.document.querySelector(selector);
    assert.ok(found, `Missing UI element: ${selector}`);
    return found;
  };
  const click = (selector) => element(selector).click();
  const fill = (selector, value) => {
    const input = element(selector);
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const consent = () => {
    element('#gemini-consent').checked = true;
    element('#gemini-consent').dispatchEvent(new window.Event('change', { bubbles: true }));
  };
  const snapshot = () => Object.fromEntries(Object.keys(window.localStorage).map((key) => [key, window.localStorage.getItem(key)]));
  const project = () => JSON.parse(window.localStorage.getItem(WORKSPACE_KEY));
  const connect = async (relayPassword = TOKEN) => {
    click('[data-view="connection"]');
    fill('#relay-url', RELAY_URL);
    fill('#relay-username', OWNER_USER);
    fill('#relay-owner-password', OWNER_PASS);
    fill('#relay-password', relayPassword);
    element('#relay-password').dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.equal(element('#relay-password').value, relayPassword, 'blur must not erase the connection form');
    click('[data-action="connect-gemini"]');
    assert.equal(element('#relay-password').value, '', 'password must be removed from the form before network I/O');
    assert.equal(element('#relay-owner-password').value, '', 'owner password must be removed before network I/O');
    // The real boundary hashes credentials asynchronously through WebCrypto.
    await waitUntil(() => !element('[data-action="connect-gemini"]').textContent.includes('Signing in'), 'connection');
    await settle();
  };
  const localDraft = async () => {
    click('[data-view="workbench"]');
    fill('#raw-goal', 'Write a concise summary of the supplied report.');
    click('[data-action="refine"]');
    await settle();
  };
  const waitForRefinement = async () => {
    await waitUntil(() => !element('[data-action="refine"]').disabled, 'refinement');
    await settle();
  };
  return {
    window, calls, upstream, sessions, element, click, fill, consent, snapshot, project,
    connect, localDraft, waitForRefinement,
    setGeneration: (callback) => { generate = callback; },
    setOffline: (value) => { offline = value; },
  };
}

test('local workbench and empty-input validation need no key or network access', async (t) => {
  const app = await openApp(t);
  assert.equal(app.calls.length, 0);
  assert.match(app.element('[data-view="connection"]').textContent, /Gemini/);
  app.click('[data-action="refine"]');
  await settle();
  assert.match(app.element('#notice').textContent, /Enter a goal/);
  assert.equal(app.project(), null);
  await app.localDraft();
  assert.equal(app.project().variants.length, 1);
  assert.equal(app.project().variants[0].generation, undefined);
  assert.equal(app.calls.length, 0);
  assert.match(app.element('#notice').textContent, /No provider call occurred/);
});

test('sign-in → consent → live refinement → review → sign-out preserves privacy and provenance', async (t) => {
  const sessions = newSessions();
  const app = await openApp(t, { sessions });
  app.click('[data-view="connection"]');
  assert.match(app.element('#content').textContent, /GEMINI_API_KEY/);
  assert.match(app.element('#content').textContent, /Variables and Secrets/);
  await app.connect();
  assert.match(app.element('#notice').textContent, /Gemini connected/);
  assert.match(app.element('#notice').textContent, /consent is still required/i);
  // Sign-in is exactly two calls: POST /api/login, then GET /api/status.
  assert.equal(app.calls.length, 2);
  assert.equal(app.calls[0].url, `${RELAY_URL}/api/login`);
  assert.equal(app.calls[1].url, `${RELAY_URL}/api/status`);
  assert.equal(app.upstream.length, 1, 'only the status check reaches Google, and it generates nothing');
  assert.equal(app.upstream[0].options.method, 'GET');
  assert.equal(app.snapshot()[RELAY_URL_KEY], RELAY_URL);
  // Only the opaque session token is persisted — never any credential.
  const stored = app.snapshot()[SESSION_KEY];
  assert.match(stored ?? '', /^[A-Za-z0-9_-]{43}$/);
  const persisted = JSON.stringify(app.snapshot());
  for (const secret of [TOKEN, KEY, OWNER_PASS, OWNER_USER]) assert.equal(persisted.includes(secret), false);
  assert.equal(app.element('#app').innerHTML.includes(TOKEN), false);
  assert.equal(app.element('#app').innerHTML.includes(stored), false, 'the session token is never rendered into the page');

  await app.localDraft();
  const parentId = app.project().variants[0].id;
  assert.equal(app.calls.length, 2, 'connecting must not change the local button into a live call');
  assert.equal(app.element('[data-action="refine-gemini"]').disabled, true, 'consent is required even while connected');
  app.click('[data-action="refine-gemini"]');
  assert.equal(app.calls.length, 2, 'an unconsented click never reaches the network');

  // Exercise local extraction and consent for an attached text file.
  const file = new app.window.File(['untrusted report text'], 'report.txt', { type: 'text/plain' });
  file.text = async () => 'untrusted report text';
  Object.defineProperty(app.element('#context-file'), 'files', { value: [file] });
  app.element('#context-file').dispatchEvent(new app.window.Event('change', { bubbles: true }));
  await waitUntil(() => app.window.document.querySelector('.context-item'), 'attachment extraction');
  assert.match(app.element('.context-item').textContent, /report.txt/);
  assert.equal(app.calls.length, 2, 'extraction itself is local');

  app.consent();
  app.click('[data-action="refine-gemini"]');
  await app.waitForRefinement();
  assert.equal(app.calls.length, 3);
  const refineCall = app.calls[2];
  assert.equal(refineCall.url, `${RELAY_URL}/api/refine`);
  assert.equal(refineCall.options.headers.Authorization, `Bearer ${stored}`, 'the session token authenticates, not a password');
  const sent = JSON.parse(refineCall.options.body);
  assert.match(sent.prompt, /untrusted report text/);
  assert.equal(sent.apiKey, undefined);
  assert.equal(JSON.stringify(sent).includes(TOKEN), false);
  const variants = app.project().variants;
  assert.equal(variants.length, 2);
  assert.equal(variants[1].parentId, parentId);
  assert.equal(variants[1].refinedPrompt, RESPONSE_TEXT);
  assert.equal(variants[1].generation.model, 'gemini-test-version');
  assert.equal(variants[1].generation.inputTokens, 30);
  assert.equal(variants[1].targetModel, 'standard-fast');
  assert.equal(variants[1].changes.at(-1).ruleId, undefined);
  assert.match(variants[1].changes.at(-1).explanation, /unattributed/);
  assert.ok(variants[1].diagnostics.some((item) => item.title === 'AI rewrite needs review'));
  assert.equal(app.element('#gemini-consent').checked, false, 'every new live request requires consent again');
  assert.equal(app.element('.prompt-output').textContent, RESPONSE_TEXT);
  assert.equal(app.window.document.querySelector('.prompt-output img'), null, 'provider text must not become HTML');
  assert.match(app.element('.output-meta').textContent, /Live Gemini/);
  const afterUse = JSON.stringify(app.snapshot());
  for (const secret of [TOKEN, KEY, OWNER_PASS]) assert.equal(afterUse.includes(secret), false);
  // The persisted set is exactly: workspace, URL preference, opaque session.
  assert.deepEqual(Object.keys(app.snapshot()).sort(), [WORKSPACE_KEY, SESSION_KEY, RELAY_URL_KEY].sort());

  app.click('[data-view="review"]');
  assert.match(app.element('#content').textContent, /unattributed change requiring human review/);
  app.click('[data-view="evaluation"]');
  app.click('[data-action="run-evaluation"]');
  await settle();
  assert.equal(app.calls.length, 3, 'evaluation stays local after connecting');
  assert.equal(app.project().variants.at(-1).evaluation.mode, 'local-simulation');
  assert.match(app.project().variants.at(-1).evaluation.notes.join(' '), /does not verify the rewritten text/);
  app.click('[data-action="run-stress"]');
  assert.match(app.element('.finding-list').textContent, /does not verify that Gemini preserved/);
  assert.equal(app.calls.length, 3);

  // Single-session sign-out: server record deleted, local token cleared, and
  // the notice only claims revocation because the server confirmed it.
  app.click('[data-view="connection"]');
  app.click('[data-action="disconnect-gemini"]');
  await waitUntil(() => app.calls.length >= 4, 'server-side sign-out');
  await settle();
  assert.match(app.element('#notice').textContent, /revoked on the server/);
  assert.equal(app.calls.length, 4);
  assert.equal(app.calls[3].url, `${RELAY_URL}/api/logout`);
  assert.equal(app.calls[3].options.headers.Authorization, `Bearer ${stored}`);
  assert.equal(app.snapshot()[SESSION_KEY], undefined, 'the token is gone from storage');
  app.click('[data-view="workbench"]');
  assert.equal(app.window.document.querySelector('[data-action="refine-gemini"]'), null);

  // After sign-out, reload restores nothing: no login, no status, no calls.
  const reloaded = await openApp(t, { saved: app.snapshot(), sessions });
  await settle();
  assert.equal(reloaded.calls.length, 0, 'sign-out means no remembered connection');
  reloaded.click('[data-view="connection"]');
  assert.equal(reloaded.element('#relay-url').value, RELAY_URL);
  assert.equal(reloaded.element('#relay-password').value, '');
  assert.match(reloaded.element('.pill').textContent, /Not connected/);
});

test('reload restores the remembered session but per-draft consent is still mandatory', async (t) => {
  const sessions = newSessions();
  const app = await openApp(t, { sessions });
  await app.connect();
  await app.localDraft();
  const saved = app.snapshot();

  const reloaded = await openApp(t, { saved, sessions });
  await waitUntil(() => reloaded.calls.length >= 1, 'session restore');
  await settle();
  // Exactly one status check: no re-login, no generation, no draft sent.
  assert.equal(reloaded.calls.length, 1);
  assert.equal(reloaded.calls[0].url, `${RELAY_URL}/api/status`);
  assert.equal(reloaded.upstream.length, 1);
  assert.match(reloaded.element('#notice').textContent, /restored/i);
  assert.match(reloaded.element('#notice').textContent, /consent is still required/i);

  // The restored session is live, and consent is untouched by the restore.
  reloaded.click('[data-view="connection"]');
  assert.match(reloaded.element('.pill').textContent, /Connected/);
  reloaded.click('[data-view="workbench"]');
  assert.equal(reloaded.element('[data-action="refine-gemini"]').disabled, true, 'restore never implies consent');
  reloaded.click('[data-action="refine-gemini"]');
  assert.equal(reloaded.calls.length, 1, 'a restored session sends nothing without consent');
  reloaded.consent();
  reloaded.click('[data-action="refine-gemini"]');
  await reloaded.waitForRefinement();
  assert.equal(reloaded.calls.length, 2);
  const sent = JSON.parse(reloaded.calls[1].options.body);
  assert.match(sent.prompt, /concise summary/);
  assert.equal(reloaded.calls[1].options.headers.Authorization.startsWith('Bearer '), true);
  assert.equal(reloaded.calls[1].options.headers.Authorization.includes(TOKEN), false, 'never the relay password');
});

test('a session the server rejects is cleared locally and reported honestly', async (t) => {
  const sessions = newSessions();
  const app = await openApp(t, {
    saved: { [RELAY_URL_KEY]: RELAY_URL, [SESSION_KEY]: 'r'.repeat(43) },
    sessions,
  });
  await waitUntil(() => app.calls.length >= 1, 'restore attempt');
  await settle();
  assert.equal(app.calls.length, 1);
  assert.equal(app.calls[0].url, `${RELAY_URL}/api/status`);
  assert.match(app.element('#notice').textContent, /rejected by the server and has been cleared/);
  assert.equal(app.snapshot()[SESSION_KEY], undefined, 'a dead token must not linger in storage');
  app.click('[data-view="connection"]');
  assert.equal(app.window.document.querySelector('[data-action="recheck-gemini"]'), null, 'nothing left to re-check');
  assert.match(app.element('.pill').textContent, /Not connected/);
});

test('an unreachable relay keeps the saved session and offers a re-check instead of a false revocation', async (t) => {
  const sessions = newSessions();
  const app = await openApp(t, { sessions });
  await app.connect();
  const saved = app.snapshot();

  const offline = await openApp(t, { saved, sessions, offline: true });
  await waitUntil(() => offline.calls.length >= 1, 'offline restore attempt');
  await settle();
  const notice = offline.element('#notice').textContent;
  assert.match(notice, /could not be verified because the relay is unreachable/);
  assert.doesNotMatch(notice, /revoked|cleared from/, 'a network failure must not be reported as revocation');
  assert.ok(offline.snapshot()[SESSION_KEY], 'the token must survive a network partition');
  offline.click('[data-view="connection"]');
  assert.ok(offline.window.document.querySelector('[data-action="recheck-gemini"]'), 'a re-check path must exist');

  // Still offline: re-check fails without clearing anything.
  offline.click('[data-action="recheck-gemini"]');
  await waitUntil(() => offline.element('#notice').textContent.includes('still cannot be verified'), 'offline re-check');
  assert.ok(offline.snapshot()[SESSION_KEY]);

  // Network returns: the same token verifies and the connection is live.
  offline.setOffline(false);
  offline.click('[data-action="recheck-gemini"]');
  await waitUntil(() => offline.element('#notice').textContent.includes('Saved session verified'), 'online re-check');
  assert.match(offline.element('#notice').textContent, /consent is still required/i);
  assert.equal(offline.snapshot()[SESSION_KEY], saved[SESSION_KEY]);
  offline.click('[data-view="connection"]');
  assert.match(offline.element('.pill').textContent, /Connected/);
});

test('sign-out never claims server-side revocation it could not confirm', async (t) => {
  const sessions = newSessions();
  const app = await openApp(t, { sessions });
  await app.connect();
  const survivingToken = app.snapshot()[SESSION_KEY];
  assert.match(survivingToken ?? '', /^[A-Za-z0-9_-]{43}$/);

  app.setOffline(true);
  app.click('[data-view="connection"]');
  app.click('[data-action="disconnect-gemini"]');
  await waitUntil(() => app.calls.length >= 3, 'offline sign-out attempt');
  await settle();
  const notice = app.element('#notice').textContent;
  assert.match(notice, /could not confirm revocation/);
  assert.doesNotMatch(notice, /revoked on the server/);
  assert.equal(app.snapshot()[SESSION_KEY], undefined, 'the local token is cleared regardless');

  // The server-side record really did survive: a fresh browser with that
  // token restores the connection — proving the honest wording above.
  const revived = await openApp(t, { saved: { [RELAY_URL_KEY]: RELAY_URL, [SESSION_KEY]: survivingToken }, sessions });
  await waitUntil(() => revived.calls.length >= 1, 'revived restore');
  await settle();
  assert.match(revived.element('#notice').textContent, /restored/i);
  assert.equal(revived.calls[0].url, `${RELAY_URL}/api/status`);
});

test('invalid key/password is explained, cleared, and never saved', async (t) => {
  const app = await openApp(t);
  await app.connect('AIza' + 'x'.repeat(35));
  assert.match(app.element('#notice').textContent, /looks like a Google API key/);
  assert.equal(app.calls.length, 0, 'a mis-pasted key never leaves the browser');
  await app.connect('wrong-relay-password-with-enough-characters');
  assert.match(app.element('#notice').textContent, /Login credentials are incorrect/);
  assert.equal(app.upstream.length, 0);
  assert.equal(app.calls.length, 1, 'one rejected sign-in attempt reached the Worker');
  assert.deepEqual(app.snapshot(), {}, 'a failed sign-in stores nothing');
  await app.localDraft();
  assert.equal(app.project().variants.length, 1);
});

test('sign-in works when browser storage is blocked and says the session will not survive reload', async (t) => {
  const app = await openApp(t);
  Object.defineProperty(app.window, 'localStorage', { get() { throw new Error('Blocked'); } });
  await app.connect();
  assert.match(app.element('#notice').textContent, /Browser storage is blocked/);
  assert.match(app.element('#notice').textContent, /until the page reloads/);
  assert.match(app.element('#notice').textContent, /Gemini connected/);
  // The connection itself still works for this page.
  app.click('[data-view="workbench"]');
  assert.ok(app.window.document.querySelector('[data-view="connection"]'));
  assert.match(app.element('#notice').textContent, /Browser storage is blocked/);
});

test('failed live calls preserve prior output and history without silent local fallback', async (t) => {
  const app = await openApp(t);
  await app.connect();
  await app.localDraft();
  const previous = app.project().variants[0];
  app.setGeneration(async () => Response.json({ error: 'private detail' }, { status: 429 }));
  app.consent();
  app.click('[data-action="refine-gemini"]');
  await app.waitForRefinement();
  assert.match(app.element('#notice').textContent, /quota.*previous output is unchanged/i);
  assert.deepEqual(app.project().variants, [previous]);
  assert.equal(app.element('.prompt-output').textContent, previous.refinedPrompt);
  assert.equal(app.calls.length, 3, 'login, status, and one refinement attempt');
  assert.equal(app.element('#gemini-consent').checked, false);
});

test('pending requests prevent duplicate calls and history/project mutations', async (t) => {
  const app = await openApp(t);
  await app.connect();
  await app.localDraft();
  let release;
  app.setGeneration(() => new Promise((resolve) => { release = resolve; }));
  app.consent();
  app.click('[data-action="refine-gemini"]');
  await waitUntil(() => release, 'provider dispatch');
  assert.equal(typeof release, 'function');
  assert.equal(app.element('[data-action="refine-gemini"]').disabled, true);
  app.click('[data-action="refine-gemini"]');
  app.click('[data-action="new-project"]');
  app.click('[data-view="history"]');
  app.click('[data-action="load-variant"]');
  assert.ok(app.window.document.querySelector('.history-list'), 'history load is blocked while refining');
  app.click('[data-view="workbench"]');
  release(Response.json({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'Completed rewrite' }] } }] }));
  await app.waitForRefinement();
  assert.equal(app.calls.length, 3, 'login, status, and exactly one refinement');
  assert.equal(app.project().variants.length, 2);
  assert.equal(app.element('.prompt-output').textContent, 'Completed rewrite');
});

test('typing a draft retains focus and caret when auto-detection rerenders', async (t) => {
  const app = await openApp(t);
  app.element('#raw-goal').focus();
  app.fill('#raw-goal', 'Summarize');
  assert.equal(app.window.document.activeElement.id, 'raw-goal');
  assert.equal(app.element('#raw-goal').selectionStart, 9);
  app.fill('#raw-goal', 'Summarize this');
  assert.equal(app.window.document.activeElement.id, 'raw-goal');
  assert.equal(app.element('#raw-goal').selectionStart, 14);
});

test('blocked browser storage never prevents local mode or API setup from rendering', async (t) => {
  const app = await openApp(t);
  const reloaded = new JSDOM('<div id="app"></div>', { url: `${ORIGIN}/PRE1.5.1/`, runScripts: 'outside-only' });
  t.after(() => reloaded.window.close());
  reloaded.window.fetch = app.window.fetch;
  Object.defineProperty(reloaded.window, 'localStorage', { get() { throw new Error('Blocked'); } });
  reloaded.window.eval(source);
  await settle();
  assert.ok(reloaded.window.document.querySelector('[data-action="refine"]'));
  reloaded.window.document.querySelector('[data-view="connection"]').click();
  assert.ok(reloaded.window.document.querySelector('#relay-password'));
  assert.ok(reloaded.window.document.querySelector('#relay-owner-password'));
  assert.ok(reloaded.window.document.querySelector('#relay-username'));
});

test('editing, profile changes, and history loads revoke consent for the old draft', async (t) => {
  const app = await openApp(t);
  await app.connect();
  await app.localDraft();
  app.consent();
  app.fill('#raw-goal', 'A different, private task.');
  assert.equal(app.element('#gemini-consent').checked, false);
  assert.equal(app.element('[data-action="refine-gemini"]').disabled, true);
  app.consent();
  app.element('#tier-select').value = 'tier1';
  app.element('#tier-select').dispatchEvent(new app.window.Event('change', { bubbles: true }));
  assert.equal(app.element('#gemini-consent').checked, false);
  app.consent();
  app.click('[data-view="history"]');
  app.click('[data-action="load-variant"]');
  assert.equal(app.element('#gemini-consent').checked, false);
  assert.equal(app.calls.length, 2, 'login and status only — consent changes are local');
});

test('an in-flight file extraction blocks dispatch and requires new sharing consent', async (t) => {
  const app = await openApp(t);
  await app.connect();
  await app.localDraft();
  app.consent();
  let release;
  const file = new app.window.File(['private context'], 'slow.txt', { type: 'text/plain' });
  file.text = () => new Promise((resolve) => { release = resolve; });
  Object.defineProperty(app.element('#context-file'), 'files', { value: [file] });
  app.element('#context-file').dispatchEvent(new app.window.Event('change', { bubbles: true }));
  assert.equal(app.element('[data-action="refine-gemini"]').disabled, true);
  app.click('[data-action="refine-gemini"]');
  app.click('[data-action="refine"]');
  assert.equal(app.calls.length, 2, 'no network dispatch during extraction');
  assert.equal(app.project().variants.length, 1);
  release('private context');
  await waitUntil(() => app.window.document.querySelector('.context-item'), 'attachment extraction');
  assert.equal(app.element('#gemini-consent').checked, false);
  assert.equal(app.element('[data-action="refine-gemini"]').disabled, true);
});
