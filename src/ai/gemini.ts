import type { ProviderAdapter, ProviderRequest, ProviderResponse } from './provider';

export interface RelayConnectionStatus {
  provider: string;
  model: string;
  connected: true;
}

/** Owner sign-in inputs. Sent only to the Worker over HTTPS, never stored. */
export interface RelayCredentials {
  username: string;
  password: string;
  relayPassword: string;
}

/** The result of a successful sign-in: the base URL and one opaque token. */
export interface RelaySession {
  url: string;
  sessionToken: string;
}

/**
 * An HTTP failure from the relay that keeps its status code, so callers can
 * tell a rejected session (401) from an unreachable relay (network error)
 * without guessing from message text.
 */
export class RelayHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = 'RelayHttpError';
  }
}

export function normalizeRelayUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error('Enter your deployed Worker URL, such as https://pre-gemini-relay.your-account.workers.dev.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('Use the HTTPS Worker base URL only, without credentials, a path, query parameters, or a fragment.');
  }
  if (url.hostname === 'generativelanguage.googleapis.com') {
    throw new Error('Enter your private relay URL, not the Google API URL. The Gemini API key belongs on the Worker.');
  }
  return url.origin;
}

/** Opaque session token minted by /api/login: base64url of 32 random bytes. */
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// Same rules the Worker enforces, checked here first so a wrong value is
// explained before any network request leaves the browser.
const CREDENTIAL_PATTERN = /^[\x21-\x7e]{32,256}$/;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validString(value: unknown, max: number): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= max;
}

function optionalCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function credentialProblem(credentials: RelayCredentials): string | null {
  const { username, password, relayPassword } = credentials;
  if (password.startsWith('AIza') || relayPassword.startsWith('AIza')) {
    return 'That looks like a Google API key. Put it in the Worker secret GEMINI_API_KEY, not in this site. Enter your owner password and relay access password here.';
  }
  if (!username.trim() || username !== username.trim() || username.length > 128 || !/^[\x20-\x7e]+$/.test(username)) {
    return 'Enter your owner username (OWNER_USERNAME): 1–128 printable ASCII characters with no leading or trailing space.';
  }
  if (!CREDENTIAL_PATTERN.test(password)) {
    return 'Enter your owner password (OWNER_PASSWORD): 32–256 non-space ASCII characters, not your Gemini API key.';
  }
  if (!CREDENTIAL_PATTERN.test(relayPassword)) {
    return 'Enter the separate RELAY_ACCESS_TOKEN password: 32–256 non-space ASCII characters. Do not enter your Gemini API key.';
  }
  return null;
}

/**
 * Signs in through POST /api/login with the owner username, owner password,
 * and relay access password in the request body — never in the URL, a query
 * parameter, or a header that proxies might log. On success the Worker
 * returns one opaque session token; the three credentials are never stored
 * anywhere by this client.
 */
export async function loginToRelay(url: string, credentials: RelayCredentials, fetcher: typeof fetch = fetch): Promise<RelaySession> {
  const base = normalizeRelayUrl(url);
  const problem = credentialProblem(credentials);
  if (problem) throw new Error(problem);
  const { username, password, relayPassword } = credentials;
  let response: Response;
  try {
    response = await fetcher(`${base}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password, relayPassword }),
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      referrerPolicy: 'no-referrer',
      // Sign-in is a single bounded round trip, not a provider call; 30s is
      // generous for it and fails long before any user patience runs out.
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error('Could not reach the relay to sign in. Check its HTTPS URL, your network, and that ALLOWED_ORIGIN matches this website origin.');
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new Error('The address did not return relay JSON. Check the Worker URL and deployment.');
  }
  if (!response.ok) {
    const message = record(data) && validString(data.error, 500)
      ? data.error.replaceAll(password, '[redacted]').replaceAll(relayPassword, '[redacted]')
      : `Sign-in failed (${response.status}). Check the Worker settings and your credentials.`;
    throw new RelayHttpError(response.status, message);
  }
  const token = record(data) && typeof data.token === 'string' ? data.token : '';
  if (!SESSION_TOKEN_PATTERN.test(token)) {
    throw new Error('The relay returned an invalid session token. Make sure this is the PRE Gemini relay.');
  }
  return { url: base, sessionToken: token };
}

/**
 * The relay adapter authenticates with the opaque session token from sign-in.
 * Never serialize this adapter: it holds the live session for this page only.
 */
export class GeminiRelay implements ProviderAdapter {
  readonly name = 'Google Gemini via private relay';
  readonly url: string;
  readonly #sessionToken: string;
  readonly #fetcher: typeof fetch;

  constructor(url: string, sessionToken: string, fetcher: typeof fetch = fetch) {
    this.url = normalizeRelayUrl(url);
    const token = sessionToken.trim();
    if (!SESSION_TOKEN_PATTERN.test(token)) {
      throw new Error('No valid session token is available. Sign in from the API connection screen to create one.');
    }
    this.#sessionToken = token;
    this.#fetcher = fetcher.bind(globalThis);
  }

  private async request(path: string, body?: ProviderRequest, method: 'GET' | 'POST' = body ? 'POST' : 'GET'): Promise<unknown> {
    const controller = new AbortController();
    // Longer than the relay's own 180s server budget (PROVIDER_TIMEOUT_MS in
    // relay/worker.mjs) so the client always outlives the Worker and can show
    // the relay's real message instead of a bare abort. The margin also covers
    // the relay's bounded transient retries and its single automatic fallback
    // attempt, all of which share that same 180s budget. The browser itself
    // still never retries: only the relay can, because only the relay knows
    // whether an upstream call was already made.
    const timer = setTimeout(() => controller.abort(), 210_000);
    try {
      let response: Response;
      try {
        response = await this.#fetcher(`${this.url}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${this.#sessionToken}`,
            ...(body ? { 'Content-Type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
          signal: controller.signal,
        });
      } catch {
        if (controller.signal.aborted) throw new Error('The relay timed out. A request may still be billed; no automatic retry was made.');
        throw new Error('Could not reach the relay. Check its HTTPS URL, your network, and that ALLOWED_ORIGIN matches this website origin.');
      }
      if (response.status === 204) return null;
      let data: unknown;
      try {
        data = await response.json();
      } catch {
        if (controller.signal.aborted) throw new Error('The relay timed out. A request may still be billed; no automatic retry was made.');
        throw new Error('The address did not return relay JSON. Check the Worker URL and deployment.');
      }
      if (!response.ok) {
        const message = record(data) && validString(data.error, 500)
          ? data.error.replaceAll(this.#sessionToken, '[redacted]')
          : `Relay request failed (${response.status}). Check the Worker settings and sign-in.`;
        throw new RelayHttpError(response.status, message);
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }

  async testConnection(): Promise<RelayConnectionStatus> {
    const result = await this.request('/api/status');
    if (!record(result) || result.connected !== true || result.provider !== 'Google Gemini' || !validString(result.model, 128)) {
      throw new Error('Unexpected connection response. Make sure this is the PRE Gemini relay.');
    }
    return { provider: result.provider, model: result.model, connected: true };
  }

  /**
   * Revokes exactly this session on the Worker (POST /api/logout). Resolves
   * only when the server confirmed deletion; a network failure rejects so the
   * caller never claims server-side revocation that did not happen.
   */
  async logout(): Promise<void> {
    await this.request('/api/logout', undefined, 'POST');
  }

  async refine(request: ProviderRequest): Promise<ProviderResponse> {
    if (!request.prompt.trim() || request.prompt.length > 40_000) {
      throw new Error('Gemini refinement requires a non-empty draft of at most 40,000 characters, including attached text. Reduce the draft or attachments.');
    }
    const result = await this.request('/api/refine', request);
    if (!record(result) || !validString(result.text, 96_000) || result.provider !== 'Google Gemini' || !validString(result.model, 128)) {
      throw new Error('The relay returned an invalid refinement. No new variant was saved.');
    }
    return {
      text: result.text,
      provider: result.provider,
      model: result.model,
      inputTokens: optionalCount(result.inputTokens),
      outputTokens: optionalCount(result.outputTokens),
      requestId: validString(result.requestId, 128) ? result.requestId : undefined,
    };
  }
}
