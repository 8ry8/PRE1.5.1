import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { relayErrorHint, validateDeploymentSecrets, verifyRelayConnection, workerBaseUrl } from '../scripts/relay-deploy-check.mjs';
import { PROVIDER_TIMEOUT_MS } from '../relay/worker.mjs';

const token = 'test-only-relay-password-with-32-characters';
const ownerUsername = 'test-owner';
const ownerPassword = 'test-only-owner-password-with-32-characters';
const session = 's'.repeat(43);
const url = 'https://pre-gemini-relay.test-account.workers.dev';
const origin = 'https://8ry8.github.io';
const secrets = {
  CLOUDFLARE_API_TOKEN: 'test-only-cloudflare-token',
  CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32),
  GEMINI_API_KEY: 'test-only-google-key',
  RELAY_ACCESS_TOKEN: token,
  OWNER_USERNAME: ownerUsername,
  OWNER_PASSWORD: ownerPassword,
};
const credentials = { ownerUsername, ownerPassword, relayPassword: token };

test('deployment preflight reports missing secret names, never their values', () => {
  assert.throws(() => validateDeploymentSecrets({ ...secrets, GEMINI_API_KEY: '' }), (error) => {
    assert.match(error.message, /Missing.*GEMINI_API_KEY/);
    for (const value of Object.values(secrets)) assert.equal(error.message.includes(value), false);
    return true;
  });
  for (const name of ['RELAY_ACCESS_TOKEN', 'OWNER_USERNAME', 'OWNER_PASSWORD']) {
    assert.throws(() => validateDeploymentSecrets({ ...secrets, [name]: '' }), (error) => {
      assert.match(error.message, new RegExp(`Missing.*${name}`));
      for (const value of Object.values(secrets)) assert.equal(error.message.includes(value), false);
      return true;
    });
  }
  assert.doesNotThrow(() => validateDeploymentSecrets(secrets));
  assert.throws(() => validateDeploymentSecrets({ ...secrets, CLOUDFLARE_ACCOUNT_ID: 'not-an-account-id' }), /account ID/);
  for (const invalid of ['', 'short', 'AIza' + 'x'.repeat(35), secrets.GEMINI_API_KEY, 'x'.repeat(257)]) {
    assert.throws(() => validateDeploymentSecrets({ ...secrets, RELAY_ACCESS_TOKEN: invalid }));
    assert.throws(() => validateDeploymentSecrets({ ...secrets, OWNER_PASSWORD: invalid }), /OWNER_PASSWORD/);
  }
  // The owner pair must be distinct from every other credential.
  assert.throws(() => validateDeploymentSecrets({ ...secrets, OWNER_PASSWORD: token }), /OWNER_PASSWORD/);
  assert.throws(() => validateDeploymentSecrets({ ...secrets, OWNER_PASSWORD: secrets.GEMINI_API_KEY }), /OWNER_PASSWORD/);
  assert.throws(() => validateDeploymentSecrets({ ...secrets, OWNER_PASSWORD: ownerUsername }), /OWNER_PASSWORD/);
  assert.throws(() => validateDeploymentSecrets({ ...secrets, OWNER_USERNAME: ' leading-space' }), /OWNER_USERNAME/);
  assert.throws(() => validateDeploymentSecrets({ ...secrets, OWNER_USERNAME: 'x'.repeat(129) }), /OWNER_USERNAME/);
});

test('deployment checks never send a password to an arbitrary or credential-bearing URL', () => {
  assert.equal(workerBaseUrl(url + '/'), url);
  for (const invalid of [undefined, '', 'https://evil.test', 'http://test.workers.dev', 'https://test.workers.dev.evil.test', 'https://u:p@test.workers.dev', url + '?token=x', url + '/api/status', url + '#fragment']) {
    assert.throws(() => workerBaseUrl(invalid));
  }
});

// Sign-in first, then the session-authenticated status check. The fetcher
// branches on the path so tests can fail either half independently.
function verifyFetcher({ login, status }) {
  const calls = [];
  const fetcher = async (...args) => {
    calls.push(args);
    const isLogin = args[0].endsWith('/api/login');
    const reply = isLogin ? login : status;
    return typeof reply === 'function' ? reply(...args) : reply;
  };
  return { calls, fetcher };
}
const loginOk = () => Response.json({ token: session });
const statusOk = () => Response.json({ connected: true, provider: 'Google Gemini', model: 'gemini-test' });

test('post-deployment verification signs in, then checks model access — no text generation', async () => {
  const { calls, fetcher } = verifyFetcher({ login: loginOk, status: statusOk });
  const result = await verifyRelayConnection(url, credentials, origin, fetcher);
  assert.deepEqual(result, { url, model: 'gemini-test' });
  assert.equal(calls.length, 2);
  const [loginUrl, loginOptions] = calls[0];
  assert.equal(loginUrl, url + '/api/login');
  assert.equal(loginUrl.includes(ownerPassword), false, 'credentials never appear in a URL');
  assert.equal(loginUrl.includes(token), false);
  assert.equal(loginOptions.method, 'POST');
  assert.equal(loginOptions.headers.Origin, origin);
  assert.equal(loginOptions.headers['Content-Type'], 'application/json');
  assert.equal(loginOptions.redirect, 'error');
  assert.deepEqual(JSON.parse(loginOptions.body), { username: ownerUsername, password: ownerPassword, relayPassword: token });
  const [statusUrl, statusOptions] = calls[1];
  assert.equal(statusUrl, url + '/api/status');
  assert.equal(statusOptions.method, 'GET');
  assert.equal(statusOptions.headers.Origin, origin);
  assert.equal(statusOptions.headers.Authorization, `Bearer ${session}`);
  assert.equal(statusOptions.redirect, 'error');
  assert.equal(statusOptions.body, undefined);
});

test('failed sign-in is reported as a sign-in failure with the relay hint, never secrets', async () => {
  await assert.rejects(verifyRelayConnection(url, credentials, origin, () => { throw new Error(token); }), (error) => {
    assert.equal(error.message.includes(token), false);
    assert.match(error.message, /sign-in check could not finish/);
    return true;
  });
  const rejected = verifyFetcher({
    login: () => Response.json({ error: 'Login credentials are incorrect.' }, { status: 401 }),
    status: statusOk,
  });
  await assert.rejects(verifyRelayConnection(url, credentials, origin, rejected.fetcher), (error) => {
    assert.match(error.message, /owner sign-in could not be verified/);
    assert.match(error.message, /HTTP 401/);
    assert.match(error.message, /Relay reported: Login credentials are incorrect/);
    assert.equal(error.message.includes(ownerPassword), false);
    return true;
  });
  const badToken = verifyFetcher({ login: () => Response.json({ token: 'too-short' }), status: statusOk });
  await assert.rejects(verifyRelayConnection(url, credentials, origin, badToken.fetcher), (error) => {
    assert.match(error.message, /owner sign-in could not be verified/);
    assert.equal(error.message.includes('too-short'), false);
    return true;
  });
});

test('failed verification does not disclose raw network or provider errors', async () => {
  for (const status of [
    async () => { throw new Error(token); },
    async () => new Response(token),
    async () => Response.json({ error: token }, { status: 502 }),
    async () => Response.json({ connected: true, provider: 'Google Gemini', model: `[${token}](https://evil.test)` }),
  ]) {
    const { fetcher } = verifyFetcher({ login: loginOk, status });
    await assert.rejects(verifyRelayConnection(url, credentials, origin, fetcher), (error) => {
      assert.equal(error.message.includes(token), false);
      assert.equal(error.message.includes(ownerPassword), false);
      assert.equal(error.message.includes(session), false);
      assert.match(error.message, /deployment completed/);
      return true;
    });
  }
});

test('failed verification names the relay\'s own setup error so CI logs are actionable', async () => {
  const notFound = 'Gemini model not found. Set GEMINI_MODEL on the Worker to a model available to your key.';
  const { fetcher } = verifyFetcher({ login: loginOk, status: () => Response.json({ error: notFound }, { status: 502 }) });
  await assert.rejects(verifyRelayConnection(url, credentials, origin, fetcher), (error) => {
    assert.match(error.message, /deployment completed/);
    assert.match(error.message, /HTTP 502/);
    assert.equal(error.message.includes(`Relay reported: ${notFound}`), true);
    return true;
  });
  // A successful status code with a malformed body is never decorated with a hint.
  const { fetcher: malformed } = verifyFetcher({ login: loginOk, status: () => Response.json({ error: notFound, connected: false }) });
  await assert.rejects(verifyRelayConnection(url, credentials, origin, malformed), (error) => {
    assert.equal(error.message.includes('Relay reported'), false);
    return true;
  });
});

test('every fixed relay error message can be surfaced, but secret-like text never is', async () => {
  const source = await readFile(new URL('../relay/worker.mjs', import.meta.url), 'utf8');
  const messages = [...source.matchAll(/'([A-Z][^'\n]{18,}\.)'/g)].map((match) => match[1]);
  assert.ok(messages.length >= 20, `expected the Worker's user-facing messages, found ${messages.length}`);
  for (const message of messages) assert.equal(relayErrorHint({ error: message }, token), message, message);

  for (const unsafe of [
    token,
    `Access denied for ${token}.`,
    'Key AIza' + 'x'.repeat(35) + ' was rejected.',
    'Gemini rejected the key AIzaShort.',
    'See https://evil.test for help.',
    'See //evil.test for help.',
    'Visit www.evil.test now.',
    '[Fix it](https://evil.test)',
    '<b>Gemini rejected the request.</b>',
    'Token: abcdefghijklmnopqrstuvwxyz0123456789',
    'Line one.\nLine two.',
    'x '.repeat(130),
  ]) {
    assert.equal(relayErrorHint({ error: unsafe }, token), '', unsafe);
  }
  for (const notAMessage of [undefined, null, {}, { error: 502 }, { error: '' }, { error: ['Gemini model not found.'] }]) {
    assert.equal(relayErrorHint(notAMessage, token), '');
  }
});

test('relay configuration uses a valid model ID and disables extra preview URLs', async () => {
  const text = await readFile(new URL('../relay/wrangler.jsonc', import.meta.url), 'utf8');
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', text);
  assert.equal(error, undefined);
  // Same rule the Worker enforces before it will contact Google.
  assert.match(config.vars.GEMINI_MODEL, /^gemini-[a-zA-Z0-9._-]{1,100}$/);
  assert.equal(config.vars.ALLOWED_ORIGIN, 'https://8ry8.github.io');
  assert.equal(config.workers_dev, true);
  assert.equal(config.preview_urls, false);
});

test('session store is a declared SQLite Durable Object with a bumpable credential version', async () => {
  const text = await readFile(new URL('../relay/wrangler.jsonc', import.meta.url), 'utf8');
  const { config, error } = ts.parseConfigFileTextToJson('wrangler.jsonc', text);
  assert.equal(error, undefined);
  // The binding the Worker's validConfig requires, and the migration that
  // creates it. Without both, every request fails closed at deploy time.
  assert.deepEqual(config.durable_objects, { bindings: [{ name: 'SESSIONS', class_name: 'RelaySessions' }] });
  assert.equal(config.migrations.length, 1);
  assert.deepEqual(config.migrations[0].new_sqlite_classes, ['RelaySessions']);
  assert.equal(config.migrations[0].tag, 'v1');
  // Non-secret revocation lever: bumping this value kills every session.
  assert.match(config.vars.SESSION_CREDENTIAL_VERSION, /^[\x21-\x7e]{1,64}$/);
  // Observability stays off: no prompts or credentials in application logs.
  assert.equal(config.observability.enabled, false);
  // The class is exported from the Worker module wrangler bundles.
  const worker = await readFile(new URL('../relay/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /export class RelaySessions/);
});

test('the shipped fallback model is valid, distinct, and accepted by the Worker', async () => {
  const text = await readFile(new URL('../relay/wrangler.jsonc', import.meta.url), 'utf8');
  const { config } = ts.parseConfigFileTextToJson('wrangler.jsonc', text);
  const fallback = config.vars.GEMINI_FALLBACK_MODEL;
  assert.equal(fallback, 'gemini-3.5-flash-lite');
  assert.match(fallback, /^gemini-[a-zA-Z0-9._-]{1,100}$/, 'same rule the Worker enforces');
  assert.notEqual(fallback, config.vars.GEMINI_MODEL, 'a fallback identical to the primary is pointless and the Worker fails closed on it');
});

test('the browser and CI checks outlive the relay server budget', async () => {
  // One budget shared by the primary and the fallback attempt.
  assert.equal(PROVIDER_TIMEOUT_MS, 180_000);
  const client = await readFile(new URL('../src/ai/gemini.ts', import.meta.url), 'utf8');
  const check = await readFile(new URL('../scripts/relay-deploy-check.mjs', import.meta.url), 'utf8');
  const clientTimeout = Number(client.match(/controller\.abort\(\), (\d[\d_]*)\)/)[1].replace(/_/g, ''));
  const checkTimeout = Number(check.match(/AbortSignal\.timeout\((\d[\d_]*)\)/)[1].replace(/_/g, ''));
  // If either waited for less than the Worker, it would abort first and report a
  // bare timeout instead of the relay's own credential-free setup message.
  assert.equal(clientTimeout, 210_000);
  assert.equal(checkTimeout, 210_000);
  assert.ok(clientTimeout > PROVIDER_TIMEOUT_MS, 'the browser must outlive the relay');
  assert.ok(checkTimeout > PROVIDER_TIMEOUT_MS, 'the CI check must outlive the relay');
  // Both models are thinking models, so the shared cap on reasoning effort is
  // what keeps a large draft inside that budget.
  const worker = await readFile(new URL('../relay/worker.mjs', import.meta.url), 'utf8');
  assert.match(worker, /thinkingConfig: \{ thinkingLevel: THINKING_LEVEL \}/);
  assert.match(worker, /const THINKING_LEVEL = 'low';/);
});

// Line-based reader for a workflow's `on:` block, so no YAML dependency is
// needed: maps each two-space-indented trigger to its non-comment body lines.
function workflowTriggers(text) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^on:\s*$/.test(line));
  assert.notEqual(start, -1, 'the workflow must declare its triggers in an on: block');
  const triggers = {};
  let current;
  for (const line of lines.slice(start + 1)) {
    if (/^[^\s#]/.test(line)) break; // the next top-level key ends the block
    const key = line.match(/^  ([A-Za-z_]+):/);
    if (key) triggers[current = key[1]] = [];
    else if (current && line.trim() && !line.trim().startsWith('#')) triggers[current].push(line.trim());
  }
  return triggers;
}

test('relay deploy starts only from explicit dispatches and never reads caller-supplied event data', async () => {
  const relay = await readFile(new URL('../.github/workflows/gemini-relay.yml', import.meta.url), 'utf8');
  const triggers = workflowTriggers(relay);
  // An allowlist, not a denylist: push, pull_request(_target), schedule,
  // workflow_run, and any other automatic trigger must never reach these secrets.
  assert.deepEqual(Object.keys(triggers).sort(), ['repository_dispatch', 'workflow_dispatch']);
  assert.deepEqual(triggers.workflow_dispatch, [], 'Run workflow takes no inputs');
  // Integrations without Actions: write (HTTP 403 on workflow_dispatch) send
  // this single event type; no other repository_dispatch event deploys.
  assert.deepEqual(triggers.repository_dispatch, ['types: [deploy-gemini-relay]']);
  // Whoever dispatches controls the event payload, so no step may interpolate it.
  assert.doesNotMatch(relay, /\$\{\{[^}]*\b(github\.event|inputs)\b/);
  // repository_dispatch always runs on the default branch; still require main.
  assert.match(relay, /if: github\.ref == 'refs\/heads\/main'/);

  assert.deepEqual(workflowTriggers('on:\n  workflow_dispatch:\n  # note\n  push:\n    branches: [main]\n\njobs:\n  x:\n'),
    { workflow_dispatch: [], push: ['branches: [main]'] }, 'the reader must see every trigger');
});

test('relay deploy is manual/main-only and secrets are isolated from Pages builds', async () => {
  const relay = await readFile(new URL('../.github/workflows/gemini-relay.yml', import.meta.url), 'utf8');
  const pages = await readFile(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');
  assert.match(relay, /workflow_dispatch:/);
  assert.match(relay, /if: github\.ref == 'refs\/heads\/main'/);
  assert.doesNotMatch(relay, /^  (push|pull_request|pull_request_target):/m);
  assert.match(relay, /contents: read/);
  assert.match(relay, /workingDirectory: relay/);
  assert.match(relay, /cloudflare\/wrangler-action@[a-f0-9]{40}/);
  assert.match(relay, /relay-deploy-check\.mjs validate/);
  assert.match(relay, /relay-deploy-check\.mjs verify/);
  // The owner sign-in pair rides the same guarded path as the other private
  // values: preflight validation, stdin secret upload, and the verify step —
  // and never the Pages build.
  for (const name of ['OWNER_USERNAME', 'OWNER_PASSWORD']) {
    assert.equal((relay.match(new RegExp(name, 'g')) ?? []).length >= 3, true, `${name} must reach validate, deploy, and verify`);
    assert.doesNotMatch(pages, new RegExp(`secrets\\.${name}`));
  }
  assert.doesNotMatch(pages, /secrets\.(GEMINI_API_KEY|RELAY_ACCESS_TOKEN|CLOUDFLARE_API_TOKEN|OWNER_USERNAME|OWNER_PASSWORD)/);
  assert.doesNotMatch(relay, /VITE_.*(KEY|TOKEN)/);
});
