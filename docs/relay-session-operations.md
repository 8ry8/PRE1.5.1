# Relay session operations — deploy, roll back, sign out, revoke

This runbook covers the remembered-connection feature: owner sign-in through
`POST /api/login`, sessions stored as SHA-256 hashes in the `SESSIONS`
Durable Object, and revocation at two scopes (one session, or every session).
The design plan is in [remembered-gemini-session-plan.md](remembered-gemini-session-plan.md).

## 1. Secret inventory

Six private GitHub repository secrets drive the relay deployment
(**Settings → Secrets and variables → Actions**). Values are entered only in
GitHub's secret form — never in chat, issues, pull requests, files, workflow
inputs, or frontend build variables.

| GitHub secret | Worker secret | Used at | Format |
| --- | --- | --- | --- |
| `CLOUDFLARE_API_TOKEN` | — (deploy auth) | Workflow only | Cloudflare API token |
| `CLOUDFLARE_ACCOUNT_ID` | — (deploy auth) | Workflow only | 32-char account ID |
| `GEMINI_API_KEY` | `GEMINI_API_KEY` | Worker → Google | Google API key |
| `RELAY_ACCESS_TOKEN` | `RELAY_ACCESS_TOKEN` | Sign-in (third factor) | 32–256 non-space ASCII, not `AIza…`, ≠ `GEMINI_API_KEY` |
| `OWNER_USERNAME` | `OWNER_USERNAME` | Sign-in (first factor) | 1–128 printable ASCII, no leading/trailing space |
| `OWNER_PASSWORD` | `OWNER_PASSWORD` | Sign-in (second factor) | 32–256 non-space ASCII, not `AIza…`, ≠ `GEMINI_API_KEY`, ≠ `RELAY_ACCESS_TOKEN`, ≠ username |

All three sign-in factors are required at `/api/login`. The Worker derives a
**credential-version fingerprint** from
`SESSION_CREDENTIAL_VERSION + OWNER_USERNAME + OWNER_PASSWORD + RELAY_ACCESS_TOKEN`
and stores it with each session; every `/api/status` and `/api/refine` request
re-derives it and compares in constant time. `SESSION_CREDENTIAL_VERSION` is an
ordinary (non-secret) variable in `relay/wrangler.jsonc`, currently `"1"`.

## 2. Durable Object plan and usage charges — verify before first deploy

Sessions live in a **SQLite-backed Durable Object** (`RelaySessions`, declared
in `relay/wrangler.jsonc` under `durable_objects` + `migrations`). Before the
first deployment of this feature:

1. Open the Cloudflare dashboard for the account behind `CLOUDFLARE_ACCOUNT_ID`
   and confirm **Durable Objects is enabled** for it. Durable Objects have
   historically been a Workers Paid-plan feature (~USD 5/month); Cloudflare has
   also offered SQLite-backed Durable Objects on the free plan within limits —
   availability and pricing change, so the dashboard (Workers & Pages → plan
   prompts) is the source of truth, not this document.
2. If your plan requires Workers Paid, review and accept that charge before
   deploying; the deployment workflow will not do it for you.
3. Usage at single-owner scale is tiny: one record per sign-in plus two
   fixed-window rate-limit counters per IP. No session list is ever enumerated;
   revocation is by fingerprint, not by scanning.

If the account does not support Durable Objects, `wrangler deploy` fails while
applying the migration — nothing partially authenticates, and the previous
Worker version keeps serving.

## 3. Deployment order (no unauthenticated window)

The feature spans two deployables: the Worker (auth + session store) and the
GitHub Pages site (sign-in UI). Deploy in this order:

1. **Add the two new secrets** `OWNER_USERNAME` and `OWNER_PASSWORD` in
   GitHub (values you choose and keep in your password manager). The other four
   secrets already exist from earlier deployments.
2. **Merge the change to `main`.** The Pages workflow builds, tests, and
   publishes the new frontend. *(If the relay workflow is dispatched first
   instead, that order is equally safe — see the invariant below.)*
3. **Immediately run the relay workflow**: Actions → *Deploy private Gemini
   relay* → *Run workflow* → `main`, or from any integration with
   Contents: write:

   ```bash
   gh api repos/8ry8/PRE1.5.1/dispatches -f event_type=deploy-gemini-relay
   ```

   The workflow validates all six secrets, runs the tests, deploys the Worker
   with the Durable Object migration, uploads the four Worker secrets
   (`GEMINI_API_KEY`, `RELAY_ACCESS_TOKEN`, `OWNER_USERNAME`, `OWNER_PASSWORD`),
   then verifies end to end: it signs in with the owner pair and checks Gemini
   model access through the issued session — without generating text.
4. **Sign in on the site** (API connection → Worker URL + the three
   credentials → *Sign in & test*) and confirm the green *Connected* pill.

**Why no unauthenticated window exists at any point:**

- Old Worker + new site: `/api/login` does not exist yet → `404`, sign-in
  fails closed. Old site + new Worker: the legacy bearer (relay password) is
  no longer accepted → `401`. Neither combination ever serves an
  unauthenticated status/refinement.
- New Worker before its secrets are set: `validConfig` fails → every endpoint
  returns `503 Relay setup is incomplete` — fail-closed, not fail-open.
- The Gemini feature (and only it) is briefly unavailable between steps 2 and
  3; local refinement, evaluation, and history never depend on the relay.

After changing any of the six GitHub secrets, rerun the workflow — the next
deployment overwrites the Worker's values with GitHub's, so dashboard-only
edits do not stick (Route A discipline in
[gemini-setup.md](gemini-setup.md#clean-slate-credential-reset-key--password)).

## 4. Rollback

1. **Frontend**: revert the merge commit on `main` (or open a revert PR and
   merge it). The Pages workflow republishes the previous UI automatically.
2. **Worker**: with the revert now on `main`, dispatch the relay workflow again
   (`deploy-gemini-relay`). It redeploys the previous Worker code.
3. The `SESSIONS` Durable Object and its `v1` migration **remain** in the
   Cloudflare account. That is intentional and harmless: rolled-back code never
   references the binding, and the stored hashes contain no usable secrets.
   Do not attempt to roll back migrations — re-applying `v1` later is
   idempotent for existing classes.
4. Sessions created under the rolled-back UI simply stop being used; they can
   be bulk-invalidated later by the revocation procedure in §6 if the feature
   returns with different credentials.

If only the Worker deployment failed mid-run, the previous Worker version is
still live (Cloudflare keeps the last successful version) — no rollback
action is needed, just fix the reported secret/config name and redeploy.

## 5. Single-session sign-out

- **UI**: API connection → **Sign out**. The site calls `POST /api/logout`
  with the session bearer, then deletes the token from browser storage.
- **Server**: the Worker deletes exactly that token's record from the
  Durable Object. The response is `204` whether or not a record existed —
  sign-out is idempotent and never reveals whether a token was live.
- **Replay after sign-out**: the same token on `/api/status` or `/api/refine`
  returns `401 Your session is no longer valid. Sign in again.`
- **Honest failure reporting**: if the server cannot be reached, the UI clears
  the local token but says the revocation *could not be confirmed* — it never
  claims server-side revocation that did not happen. A `401` on logout means
  the server already had no such session (reported as "confirmed no such
  session exists").
- Signing out on one browser affects only that session token; other browsers
  keep their own sessions until they sign out or are hit by a global
  revocation.

## 6. Emergency global revocation (all sessions at once)

Two equivalent levers — both take effect on every session's **next request**
(sessions are checked on every status/refinement call; there is no long-lived
cookie to wait out):

**Option A — rotate a credential (no code change):**

1. GitHub → Settings → Secrets → overwrite `OWNER_PASSWORD`
   (or `OWNER_USERNAME`, or `RELAY_ACCESS_TOKEN`) with a fresh value.
2. Run the relay workflow again.
3. The fingerprint changes → every existing session fails its next check with
   `401` and the UI clears it. Sign in again with the new credentials.

**Option B — bump the version fingerprint (no credential change):**

1. In `relay/wrangler.jsonc`, change `"SESSION_CREDENTIAL_VERSION": "1"` to
   any new value, e.g. `"2"`.
2. Merge to `main`, run the relay workflow.
3. Same result: every existing session is invalid immediately.

Neither lever needs the session list enumerated — records are keyed by token
hash, and an unmatched fingerprint denies access regardless of whether the
record still exists. To also *delete* the stale records, sign out normally
from each device you still control; abandoned records are inert (they can
never authenticate again once the fingerprint moved).

## 7. Rate limits and abuse bounds

| Endpoint | Limiter | Threshold |
| --- | --- | --- |
| All endpoints | Native binding `GEMINI_LIMITER` (per IP) | 10 requests / 60 s |
| `/api/login` | Durable Object fixed window (per IP) | 5 attempts / 300 s → `429` + `Retry-After` |
| `/api/logout` | Durable Object fixed window (per IP) | 10 attempts / 60 s → `429` + `Retry-After` |
| Provider work | `GEMINI_LIMITER` (personal account key) | 1 unit per request, +1 per fallback switch |

Every login attempt counts (including malformed bodies) and is checked before
the body is read. Rate-limit state lives in the Durable Object, so restarting
a Worker isolate does not reset a window.

## 8. Quick verification (no site needed)

```bash
# 1. Sign in (credentials go in the body, never the URL)
curl -s -X POST https://YOUR-SUBDOMAIN.workers.dev/api/login \
  -H "Origin: https://8ry8.github.io" \
  -H "Content-Type: application/json" \
  -d '{"username":"…","password":"…","relayPassword":"…"}'
# → {"token":"<43-char opaque token>"}

# 2. Status with the session bearer (not the relay password)
curl -s https://YOUR-SUBDOMAIN.workers.dev/api/status \
  -H "Origin: https://8ry8.github.io" \
  -H "Authorization: Bearer <token from step 1>"
# → {"provider":"Google Gemini","model":"gemini-3.8-flash","connected":true}

# 3. Sign out
curl -s -o /dev/null -w '%{http_code}\n' -X POST \
  https://YOUR-SUBDOMAIN.workers.dev/api/logout \
  -H "Origin: https://8ry8.github.io" \
  -H "Authorization: Bearer <token>"
# → 204
```

Expected failures: `401 Login credentials are incorrect.` for any wrong
factor (same message for all three), `401 Your session is no longer valid.
Sign in again.` for a revoked/rotated session, `403` for a wrong Origin,
`429` past the login threshold, `503` for missing secrets or an unreachable
`SESSIONS` binding. Do not pipe secrets through `echo` (it appends a
newline that becomes part of the value).
