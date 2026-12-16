import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const requiredSecrets = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'GEMINI_API_KEY', 'RELAY_ACCESS_TOKEN', 'OWNER_USERNAME', 'OWNER_PASSWORD'];

export function validateDeploymentSecrets(env) {
  const missing = requiredSecrets.filter((name) => typeof env[name] !== 'string' || !env[name].trim());
  if (missing.length) {
    throw new Error(`Missing GitHub Actions repository secrets: ${missing.join(', ')}. Add them in Settings > Secrets and variables > Actions, then run this workflow again. Never paste their values into chat or source code.`);
  }
  if (!/^[a-f0-9]{32}$/i.test(env.CLOUDFLARE_ACCOUNT_ID)) {
    throw new Error('CLOUDFLARE_ACCOUNT_ID must be the 32-character account ID from your Cloudflare account, not an email address or token.');
  }
  if (!/^[\x21-\x7e]{32,256}$/.test(env.RELAY_ACCESS_TOKEN) || env.RELAY_ACCESS_TOKEN.startsWith('AIza') || env.RELAY_ACCESS_TOKEN === env.GEMINI_API_KEY) {
    throw new Error('RELAY_ACCESS_TOKEN must be a separate random password of 32–256 non-space ASCII characters, not the Gemini API key.');
  }
  // The owner sign-in pair must satisfy the same rules the Worker enforces
  // at /api/login, so a bad value fails here — before any deployment — with
  // the secret's name and never its value.
  if (!/^[\x20-\x7e]{1,128}$/.test(env.OWNER_USERNAME) || env.OWNER_USERNAME !== env.OWNER_USERNAME.trim()) {
    throw new Error('OWNER_USERNAME must be 1–128 printable ASCII characters with no leading or trailing space.');
  }
  if (!/^[\x21-\x7e]{32,256}$/.test(env.OWNER_PASSWORD) || env.OWNER_PASSWORD.startsWith('AIza') ||
      env.OWNER_PASSWORD === env.GEMINI_API_KEY || env.OWNER_PASSWORD === env.RELAY_ACCESS_TOKEN ||
      env.OWNER_PASSWORD === env.OWNER_USERNAME) {
    throw new Error('OWNER_PASSWORD must be a separate random password of 32–256 non-space ASCII characters — not the Gemini key, the relay password, or the username.');
  }
}

export function workerBaseUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Deployment did not report a Worker URL. Check the Cloudflare deployment step.'); }
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.workers.dev') || url.username || url.password || url.port || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Expected a clean HTTPS workers.dev URL from the deployment. Check that workers_dev is enabled in relay/wrangler.jsonc.');
  }
  return url.origin;
}

// The relay's error strings are fixed, credential-free setup hints (the same text
// the website shows after Test & connect), e.g. "Gemini model not found. ...".
// Surface one only if it still looks like such a sentence: short, plain
// punctuation, and no URLs, markup, key-like prefixes, or long opaque tokens.
export function relayErrorHint(data, accessToken) {
  const message = typeof data?.error === 'string' ? data.error.trim() : '';
  if (!message || message.length > 240) return '';
  if (!/^[A-Za-z0-9 .,;:'’()/_-]+$/.test(message) || /\S{25,}|\/\/|https?:|www\./i.test(message)) return '';
  if (/AIza/.test(message) || (accessToken && message.includes(accessToken))) return '';
  return message;
}

// Signs in with the owner credentials (POST /api/login), then checks the
// model with the issued session token (GET /api/status). No text generation
// is attempted, and neither the credentials nor the session token are ever
// printed, logged, or put in a URL.
export async function verifyRelayConnection(url, credentials, allowedOrigin, fetcher = fetch) {
  const base = workerBaseUrl(url);
  const { ownerUsername, ownerPassword, relayPassword } = credentials ?? {};
  if (!/^[\x20-\x7e]{1,128}$/.test(ownerUsername ?? '')) throw new Error('OWNER_USERNAME is missing or invalid.');
  if (!/^[\x21-\x7e]{32,256}$/.test(ownerPassword ?? '') || !/^[\x21-\x7e]{32,256}$/.test(relayPassword ?? '')) {
    throw new Error('OWNER_PASSWORD or RELAY_ACCESS_TOKEN is missing or invalid.');
  }
  let origin;
  try { origin = new URL(allowedOrigin); } catch { throw new Error('ALLOWED_ORIGIN is invalid in the Worker configuration.'); }
  if (origin.protocol !== 'https:' || origin.origin !== allowedOrigin) throw new Error('ALLOWED_ORIGIN must be an HTTPS origin without a path or trailing slash.');
  let response;
  let data;
  try {
    response = await fetcher(`${base}/api/login`, {
      method: 'POST',
      headers: { Origin: allowedOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: ownerUsername, password: ownerPassword, relayPassword }),
      redirect: 'error',
      // Generous, bounded: sign-in is one small round trip, but a false CI
      // failure from a slow edge is worse than a long ceiling. The same
      // ceiling covers the status check below.
      signal: AbortSignal.timeout(210_000),
    });
    data = await response.json();
  } catch {
    // Do not print request headers, bodies, or raw network/provider errors.
    throw new Error('Worker deployment completed, but its sign-in check could not finish. Check its URL and test again in the website’s API connection screen.');
  }
  if (!response.ok || typeof data?.token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(data.token)) {
    const hint = response.ok ? '' : relayErrorHint(data, relayPassword);
    throw new Error(`Worker deployment completed, but owner sign-in could not be verified (HTTP ${response.status}).${hint ? ` Relay reported: ${hint}` : ''} Check the OWNER_USERNAME, OWNER_PASSWORD, and RELAY_ACCESS_TOKEN secrets. No text generation was attempted.`);
  }
  const sessionToken = data.token;
  try {
    response = await fetcher(`${base}/api/status`, {
      method: 'GET',
      headers: { Origin: allowedOrigin, Authorization: `Bearer ${sessionToken}` },
      redirect: 'error',
      // Above the relay's own 180s server budget so the check reports the
      // relay's real error rather than aborting first. The status endpoint does
      // a single model lookup, so in practice this returns in well under a
      // second; the generous limit only prevents a false CI failure.
      signal: AbortSignal.timeout(210_000),
    });
    data = await response.json();
  } catch {
    throw new Error('Worker deployment completed, but its connection check could not finish. Check its URL and test again in the website’s API connection screen.');
  }
  if (!response.ok || data?.connected !== true || data?.provider !== 'Google Gemini' || typeof data?.model !== 'string' || !/^gemini-[a-zA-Z0-9._-]{1,100}$/.test(data.model)) {
    const hint = response.ok ? '' : relayErrorHint(data, relayPassword);
    throw new Error(`Worker deployment completed, but Gemini access could not be verified (HTTP ${response.status}).${hint ? ` Relay reported: ${hint}` : ''} Check the Worker secrets, ALLOWED_ORIGIN, GEMINI_MODEL, and Google quota/billing. The website's Sign in & test button can show the setup error. No text generation was attempted.`);
  }
  return { url: base, model: data.model };
}

async function main() {
  if (process.argv[2] === 'validate') {
    validateDeploymentSecrets(process.env);
    console.log('All required deployment secrets are present and pass format checks. Values were not printed.');
    return;
  }
  if (process.argv[2] !== 'verify') throw new Error('Use validate or verify.');
  const url = workerBaseUrl(process.env.RELAY_URL);
  // Publish only the non-secret URL; never put credentials in logs or artifacts.
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `## Gemini relay deployed\n\nWorker URL: **${url}**\n\nOpen the website’s **API connection** screen and enter this URL plus your owner username, owner password, and relay access password to sign in. Do not enter the Gemini API key.\n\n`);
  const ts = await import('typescript');
  const { config, error } = ts.parseConfigFileTextToJson('relay/wrangler.jsonc', readFileSync('relay/wrangler.jsonc', 'utf8'));
  if (error) throw new Error('Cannot read relay/wrangler.jsonc.');
  let result;
  try {
    result = await verifyRelayConnection(url, {
      ownerUsername: process.env.OWNER_USERNAME,
      ownerPassword: process.env.OWNER_PASSWORD,
      relayPassword: process.env.RELAY_ACCESS_TOKEN,
    }, config?.vars?.ALLOWED_ORIGIN);
  } catch (error) {
    // Show the (credential-free) reason on the run page, not only in raw logs.
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
      `**Connection check failed:** ${error.message}\n`);
    throw error;
  }
  console.log(`Owner sign-in and Gemini model access verified: ${result.model}. No text generation was performed.`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    `Owner sign-in and key/model access verified for **${result.model}** without generating text. Generation still depends on provider quota and billing.\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Every error exposed by this script is deliberately credential-free.
    console.error(error.message);
    process.exitCode = 1;
  });
}
