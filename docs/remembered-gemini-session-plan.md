# Remembered Gemini session — implementation and security plan

> This is the plan handed to the coding agent for execution. It is kept in the
> repository so the implemented behavior in `relay/worker.mjs`,
> `src/ai/gemini.ts`, and the tests can be checked against the requirements
> it states. The operational follow-up (deployment order, rollback, revocation)
> lives in [relay-session-operations.md](relay-session-operations.md).

You are tasked with executing the implementation and security plan for a persistent, remembered Gemini relay connection across a GitHub Pages frontend and a Cloudflare Worker backend.

## Context and Objectives

The existing application keeps the relay password in volatile page memory and disconnects on reload. You must implement a persistent session architecture satisfying the following operational requirements:

- **Authentication**: Single owner authentication requiring a dedicated username, password, and the existing relay access password. The Gemini API key remains a backend Worker secret and must never be exposed to the client.
- **Session Lifecycle**: Generate cryptographically random, non-expiring (until explicitly revoked or invalidated by credential rotation) session bearer tokens. The client stores only this opaque session token. The server stores only a cryptographic hash of the token along with metadata (creation timestamp, credential-version fingerprint).
- **Security & Threat Mitigation**: Prevent credential leaks in URLs, logs, notification history, or project exports. Constant-time comparisons for secrets, strict origin validation, rate-limited endpoints, and fail-closed error handling. Per-draft Gemini consent must remain strictly mandatory regardless of remembered connection state.
- **Revocation**: Provide explicit single-session logout (deleting client storage and the backend record) and an emergency global revocation mechanism (via credential rotation or version fingerprint bump).

## Implementation Scope & Tasks

1. **Cloudflare Durable Object Session Store (`relay/wrangler.jsonc`)**
   - Define and configure a strongly consistent Durable Object binding and migration schema for session management.
   - Implement storage operations that store only a cryptographic hash of the session token, creation timestamp, and credential-version fingerprint.
   - Ensure zero logging of raw tokens or credentials.

2. **Backend Authentication & Relay Endpoints (`relay/worker.mjs`)**
   - Create bounded, rate-limited `/login` and `/logout` endpoints.
   - Validate owner credentials and relay access passwords using constant-time string comparisons. Return generic error messages on failure.
   - Enforce exact-origin checks and fail-closed semantics if bindings or configurations are unreachable.
   - Require a valid session for status checks and AI refinement requests.
   - Implement server-side session deletion on logout and global invalidation when credential fingerprints rotate.

3. **Secrets, Configuration & Deployment Workflows**
   - Integrate separate owner login credentials into deployment workflows and environment preflight checks without committing secrets to source control.
   - Provide operational documentation detailing deployment order (zero-downtime, avoiding unauthenticated windows), rollback procedures, single-session sign-out, and global emergency revocation.

4. **Frontend Session Management (`src/ai/gemini.ts` & UI)**
   - Update the UI connection flow to authenticate via the new login endpoints.
   - Store only the opaque session token in persistent browser storage.
   - Implement automatic session restoration and validation on application load.
   - Gracefully handle blocked storage, network partitions, rejected tokens, and partial revocation failures without falsely reporting server-side revocation.
   - Ensure remembered connections never bypass per-draft consent prompts.

5. **Testing & Verification**
   - Implement unit and integration tests covering:
     - Valid and invalid credential checks.
     - Rate-limiting thresholds and origin enforcement.
     - Token generation, hashing, and Durable Object persistence.
     - Single-session logout and replay rejection.
     - Global session invalidation upon credential/fingerprint rotation.
     - Client-side storage failure and reconnection edge cases.
     - Strict isolation of Gemini consent from session state.

## Execution Instructions

- Take ownership of executing this plan within the project workspace.
- Report each action taken, verify each code and configuration change against the requirements, and halt once all items in the checklist are fully implemented and verified.
- If any required file, configuration binding, or environment variable is missing, specify the exact missing input via a clear placeholder (e.g., `[MISSING: <description>]`) rather than guessing.

## Output Contract

Return your final status report and structured summary inside a single fenced `json` block with this schema:

```json
{
  "status": "COMPLETED" | "BLOCKED",
  "missing_inputs": ["string"],
  "modified_files": ["string"],
  "verification_results": [
    {
      "component": "string",
      "status": "PASSED" | "FAILED",
      "details": "string"
    }
  ],
  "security_audit": {
    "constant_time_checks": boolean,
    "hashed_token_storage": boolean,
    "origin_validation": boolean,
    "mandatory_draft_consent_preserved": boolean
  },
  "summary": "string"
}
```

## Constraints

- Place the final JSON artifact last in the response.
- Do not claim that an action, tool call, command, or test succeeded unless it was executed and observed.
