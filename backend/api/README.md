# Authenticated Control API — Person 2 Phase 1

Status: `POST /v1/sessions/{sessionId}/stream-url`, the Transcribe signer, and an explicitly guarded single-session smoke-test Lambda entry point are implemented and fake-tested. A manual `us-east-2` development deployment issued a capability that Amazon Transcribe accepted during a real browser stream on 2026-11-07. The [AWS storage handoff](../../docs/aws-storage.md) records the standalone development `POST /segments` Lambda and its smoke tests. See [Implementation status](#implementation-status).

## Initial deliverable

Implement injectable, Lambda-compatible handlers for:

- create/list/read/rename owned sessions;
- owner/state-checked direct Transcribe URL issuance;
- idempotent final-segment saves and acknowledgments;
- idempotent session completion; and
- owner-checked deletion.

Derive the owner from validated Cognito claims. Validate requests/responses with shared Zod schemas. Inject identity, signer, repository, clock, and ID generation so local tests use fakes.

The signer uses Lambda runtime IAM credentials and returns a short-lived WebSocket URL with `Cache-Control: no-store`. It never returns secret access keys, persists the URL, or proxies audio. The initial proposed connection-start expiry is 60 seconds pending integration verification.

Treat uploaded final text and provider metadata as untrusted `client-uploaded` content. Verify session ownership and lifecycle state before signing, saving, completing, renaming, or deleting.

## Phase 1 handoff

Co-own the Zod contract PR with Person 3 and review with Persons 1/4. Define narrow repository methods with Person 4 and use the same deterministic fake. Give Person 5 safe error cases for cross-user access, duplicate/conflicting upload, signing rejection, stale epoch, and state conflict.

## Later

Recorded-file/batch endpoints, export/download jobs, summaries, arbitrary profiles, and production-scale admission are not initial assignments.

---

## Implementation status

| Deliverable | State |
|---|---|
| Owner/state-checked Transcribe URL issuance | **Implemented, fake-tested, development-smoke-verified.** Real Cognito access-token claims reached Lambda through API Gateway and the returned URL opened Transcribe. |
| Guarded first-stream Lambda entry point | **Implemented, fake-tested, manually deployed for development smoke.** Uses non-durable single-session state and is not an MVP repository. |
| Create session (`POST /v1/sessions`) | **Implemented, fake-tested.** Requires an `Idempotency-Key` header; a retry with the same key and request returns the original session. See [How create session works](#how-create-session-works). |
| List and read sessions (`GET /v1/sessions`, `GET /v1/sessions/{sessionId}`) | **Implemented, fake-tested.** Bounded pages with opaque cursors; the detail view returns the transcript as ordered saved finals. See [How reading sessions works](#how-reading-sessions-works). |
| Save final segments (`POST /v1/sessions/{sessionId}/segments`) | **Implemented, fake-tested.** Per-segment results; retries are safe through segment identity; stored text is never overwritten. See [How saving segments works](#how-saving-segments-works). Ayman's standalone development `POST /segments` Lambda is separate and is superseded by this route once deployed. |
| Complete, rename, delete (`POST …/complete`, `PATCH /v1/sessions/{sessionId}`, `DELETE /v1/sessions/{sessionId}`) | **Implemented, fake-tested.** See [How complete, rename and delete work](#how-complete-rename-and-delete-work). Every Phase 1 route now exists. |
| Full repository interface, in-memory fake, conformance suite | **Implemented, fake-tested.** `SessionRepository` in `src/ports.ts` covers every route; the fake and a 33-test conformance suite define the behavior the DynamoDB adapter must match. |
| DynamoDB repository adapter | Not started (Person 4). Must pass the conformance suite. |
| Production Lambda entry point and logger (`app-lambda.ts`) | **Implemented, fake-tested, not deployed.** Routes all eight `/v1` routes; refuses to start until Person 4's durable repository is plugged in. See [How the production Lambda is wired](#how-the-production-lambda-is-wired). |
| Rate limiter | Not started. Every request is admitted until per-user limits are decided. |

"Fake-tested" means the normal automated tests use fake identity, repository, clock, signer, limiter and logger, plus the real signer with synthetic credentials; they make no AWS or network calls. Separately, the dated manual smoke established runtime compatibility for one development configuration. Repository commands still do not create or modify AWS resources.

## How the stream-URL handler works

```text
API Gateway (JWT verified) → handler
  1. identity     owner = `sub` claim; ID tokens rejected              → UNAUTHORIZED
  2. validate     session ID from the path, empty or `{}` body        → INVALID_INPUT
  3. admit        injected rate limiter                               → RATE_LIMITED / CAPACITY_LIMIT
  4. allocate     ONE atomic repository call: owner + state check,
                  next stream epoch                                   → NOT_FOUND / STATE_CONFLICT
  5. language     session language must be on the allowed list        → INVALID_INPUT
  6. sign         presigned wss URL via the injected signer           → SIGNING_FAILED
  7. validate     our own response with streamUrlResponseSchema       → SIGNING_FAILED
  8. respond      200 + Cache-Control: no-store                       (any throw → INTERNAL_ERROR)
```

Every response, success or error, carries `Cache-Control: no-store`. Errors use the shared envelope with fixed safe messages. The signed URL appears only in the 200 body. It never appears in an error body, a log, or a validation message. A foreign session and a missing session produce identical responses.

## How create session works

```text
API Gateway (JWT verified) → handler
  1. identity     owner = `sub` claim; ID tokens rejected                  → UNAUTHORIZED
  2. idempotency  `Idempotency-Key` header, 1–128 of [A-Za-z0-9._:-]         → INVALID_INPUT
  3. body         { languageCode, title? } via createSessionRequestSchema   → INVALID_INPUT
  4. language     must be on the allowed list                              → INVALID_INPUT
  5. admit        injected rate limiter                                    → RATE_LIMITED / CAPACITY_LIMIT
  6. create       repository.createSession(owner, new ID, key + fingerprint)
                    CREATED or REPLAYED → 201 + Session (identical body on a retry)
                    IDEMPOTENCY_CONFLICT → 409 STATE_CONFLICT, nothing created
  7. validate     our own response with sessionSchema                      (any throw → INTERNAL_ERROR)
```

- **Why the key.** If the reply is lost after the session was created, the browser retries. The key makes the retry return the same session instead of creating an orphaned second one. The browser should generate one random key per "new session" action and reuse it on retries.
- **Fingerprint.** A SHA-256 hash of the normalized request (`languageCode` plus the trimmed `title`), so JSON whitespace, key order and title padding do not count as a different request.
- **IDs.** The server generates `sess_<uuid>` through the injected `IdGenerator`; clients never choose IDs.
- **Default title.** `Untitled session` when none is given.

## How reading sessions works

```text
GET /v1/sessions                        history list, newest first
  identity → query (limit default 20, max 50; cursor) → admit → repository.listSessions
  200 { items, nextCursor? }      bad or foreign cursor, unknown parameter → 400 INVALID_INPUT

GET /v1/sessions/{sessionId}            one session plus its transcript
  identity → session ID + query (limit default 100, max 200; cursor) → admit
  → repository.getSession → repository.listSegments
  200 { ...session, segments: { items, nextCursor? } }
  missing, foreign or deleted → identical 404     bad cursor → 400
```

- **Pagination.** Each response is one bounded page. Pass `nextCursor` back as `?cursor=` for the next page. Cursors are opaque and bound to the owner (and, for segments, to the session), so another user's or another session's cursor is rejected.
- **Transcript order.** Segments come back ordered by `streamEpoch`, `startMs`, then `resultId`, each with `client-uploaded` provenance. The browser joins them into one document (ADR-012).
- **Privacy.** Every response is `no-store`. Logs carry only the event name and error code, never titles, transcript text or IDs.

## How saving segments works

```text
POST /v1/sessions/{sessionId}/segments     body { segments: [1–25 finals] }, Idempotency-Key header
  identity → session ID + key + body (64 KB cap, shared schema) → admit
  → repository.saveSegments (one conditional write per segment)
  200 { results: [one per segment, in input order] }
        SAVED | DUPLICATE (identical retry) | REJECTED (EPOCH_NOT_ISSUED | IDENTITY_CONFLICT)
  missing, foreign or deleted → identical 404     not STREAMING (e.g. completed) → 409
```

- **Durable acknowledgment.** The response is sent only after the writes succeed. `SAVED` and `DUPLICATE` both mean the text is stored, so the UI can mark either as saved.
- **Safe retries.** Each segment's identity (`streamEpoch`, `resultId`) deduplicates it, so resending a batch never stores anything twice. The `Idempotency-Key` header is required by the contract but not stored.
- **No overwrites.** Same identity with different text is `IDENTITY_CONFLICT`; the stored text stays.
- **Late finals.** After a reconnect, finals from an earlier, already issued epoch are still accepted.
- **Untrusted content.** Text is client-supplied, bounded, stored as `client-uploaded`, and never logged.

## How complete, rename and delete work

| Route | Body | Success | Errors |
|---|---|---|---|
| `POST /v1/sessions/{sessionId}/complete` | absent or `{}` | `200` completed session | 404 missing/foreign/deleted · 409 `FAILED` |
| `PATCH /v1/sessions/{sessionId}` | `{ "title" }`, trimmed, 1–120 chars | `200` updated session | 404 |
| `DELETE /v1/sessions/{sessionId}` | none allowed | `204`, empty body | 404 (including already deleted) |

- **Complete** closes the session: afterwards stream-URL and segment uploads return `409`, while reading, renaming and deleting still work. It is idempotent (a repeat returns the same session and original `completedAt`) and allowed from `CREATED`. It cannot prove every provider final was uploaded; the browser calls it only after its observed uploads settle.
- **Rename** changes only the title and works in every readable state, including `COMPLETED`.
- **Delete** marks the session as deleting first, so every route returns `404` for it immediately, then removes it and its segments.
- None of the three needs an `Idempotency-Key`: each is naturally safe to repeat.

## How the production Lambda is wired

One Lambda serves every `/v1` route. API Gateway (HTTP API, payload v2, Cognito JWT authorizer) puts the matched route on the event as `routeKey`, for example `"PATCH /v1/sessions/{sessionId}"`, and `createApp` sends it to that route's handler. An unknown route key returns a safe `404`. `ROUTE_KEYS` in `src/app.ts` is the list infrastructure must configure.

| File | Role |
|---|---|
| `app.ts` | `createApp(deps)`: builds all handlers once and routes by `routeKey`. Pure, so tests run it with fakes. |
| `app-config.ts` | `loadAppConfig(env)`: validates environment variables at cold start; messages never echo values. |
| `logging.ts` | `createJsonLogger()`: one JSON line per event, `{event, code?}` only, for CloudWatch. |
| `app-lambda.ts` | The deployable `handler`: composes real config, signer, ID generator, clock, logger and repository, cached across warm invocations. |

Environment variables:

| Variable | Required | Meaning |
|---|---|---|
| `AWS_REGION` | yes (Lambda sets it) | Transcribe Region |
| `ALLOWED_LANGUAGE_CODES` | yes | comma-separated, for example `en-US,es-US` |
| `STREAM_URL_EXPIRY_SECONDS` | no | default 60, at most 300 |
| Table names | adapter-defined | read by Person 4's adapter inside `createRepository(env)` |

**Plugging in the DynamoDB adapter:** replace the body of `createRepository(env)` in `src/app-lambda.ts` with the adapter's constructor. Nothing else changes. The adapter must pass `describeSessionRepositoryConformance` first. Until then the function throws, so a deployment fails loudly rather than serving from non-durable memory.

Build the self-contained Lambda file with `npm run bundle:app --workspace @live-transcription/api`. The output is `backend/api/dist/app/index.mjs` and the Lambda handler is `index.handler`. The Lambda role needs `transcribe:StartStreamTranscriptionWebSocket` plus the adapter's DynamoDB permissions. Nothing here creates or changes AWS resources.

## Layout

```text
src/
├── index.ts          public exports
├── config.ts         validateStreamUrlConfig: Region, expiry (default 60, at most 300), allowed languages
├── ports.ts          injectable interfaces: Clock, IdGenerator, SessionRepository, TranscribeUrlSigner, RateLimiter, Logger
├── ids.ts            createRandomIdGenerator(): sess_<uuid>
├── time.ts           toIsoSeconds(): ISO 8601 UTC with whole seconds
├── http/             shared by every route
│   ├── events.ts     minimal API Gateway HTTP API event and result shapes
│   ├── identity.ts   owner from validated JWT claims
│   ├── handler.ts    createRoute: shared auth, admission, rejection logging and safe 500s; queryParameters
│   ├── request.ts    readJsonBody (base64, size bound, parse) and readHeader (case-insensitive)
│   └── responses.ts  response helpers, placeholder status mapping, fixed safe messages
├── routes/           one file per route
│   ├── stream-url.ts     createStreamUrlHandler(deps): POST /v1/sessions/{sessionId}/stream-url
│   ├── create-session.ts createCreateSessionHandler(deps): POST /v1/sessions
│   ├── list-sessions.ts  createListSessionsHandler(deps): GET /v1/sessions
│   ├── get-session.ts    createGetSessionHandler(deps): GET /v1/sessions/{sessionId}
│   ├── save-segments.ts  createSaveSegmentsHandler(deps): POST /v1/sessions/{sessionId}/segments
│   ├── complete-session.ts createCompleteSessionHandler(deps): POST /v1/sessions/{sessionId}/complete
│   ├── rename-session.ts   createRenameSessionHandler(deps): PATCH /v1/sessions/{sessionId}
│   └── delete-session.ts   createDeleteSessionHandler(deps): DELETE /v1/sessions/{sessionId}
├── aws/              code that talks to AWS (focus of real-AWS verification and IAM review)
│   └── transcribe-signer.ts  createTranscribeUrlSigner(credentials), lambdaRuntimeCredentials()
├── integration/
│   └── single-session-repository.ts  guarded, non-durable first-stream test adapter
├── app.ts            createApp(deps): one router for every /v1 route; ROUTE_KEYS
├── app-config.ts     loadAppConfig(env): validated environment configuration
├── app-lambda.ts     production Lambda entry point; createRepository(env) is the adapter plug-in point
├── logging.ts        createJsonLogger(): allow-listed JSON log lines for CloudWatch
├── smoke-test-lambda.ts  API Gateway entry point for the first real stream test only
└── testing/          test support; excluded from the build, never import from production code
    ├── fakes.ts                   in-memory reference SessionRepository and other fakes
    ├── read-routes.ts             shared helpers for the read-route tests
    └── repository-conformance.ts  behavior suite every SessionRepository must pass
```

Tests sit beside the code they test as `*.test.ts`. Where new code goes:

- **A new route:** a file in `routes/` with its test beside it. Reuse `http/` for identity, parsing and responses.
- **A new interface:** add it to `ports.ts`, and add its fake to `testing/fakes.ts`.
- **Code that calls an AWS service:** `aws/`. Person 4's DynamoDB adapter may live here or in `backend/persistence/`; agree with Person 4.
- **Avoid** splitting `ports.ts` into one file per interface, or adding a service layer between routes and ports, until the code is large enough to need it.

## Interfaces and who supplies them

| Interface | Production implementation | Owner |
|---|---|---|
| `SessionRepository` | DynamoDB adapter | Person 4 |
| `TranscribeUrlSigner` | `createTranscribeUrlSigner(lambdaRuntimeCredentials())` | Person 2 (exists) |
| `RateLimiter` | Real per-user limits | Undecided (decision queue blocker 3) |
| `Logger` | Allow-listed structured logger | Person 2 / Person 5, not written |
| `Clock` | `{ now: () => new Date() }` | Trivial |

The deliverable above also lists ID generation. The stream-URL route creates no IDs, so that interface comes with the create-session handler.

### Contract for the repository adapter (Person 4)

`SessionRepository` in `src/ports.ts` is the full storage interface. Each handler depends only on the slice it uses: the stream-URL handler and the smoke-test adapter use `StreamEpochRepository` (`allocateStreamEpoch` only).

**Rules for every method**

1. The owner is always passed in. A missing session, another user's session and a session being deleted all return `NOT_FOUND`, indistinguishably.
2. Every check-and-change is one atomic conditional write, never a read followed by a write.
3. Business outcomes are returned as named statuses. A thrown error means storage failed (the handler returns `INTERNAL_ERROR`).
4. Timestamps and session IDs come from the caller.

| Method | Outcomes | Behavior |
|---|---|---|
| `createSession(owner, session, idempotency)` | `CREATED`, `REPLAYED`, `IDEMPOTENCY_CONFLICT` | New sessions start `CREATED` at epoch 0. Same key and fingerprint replays the original session; same key with another fingerprint creates nothing. Keys are scoped per owner. |
| `getSession(owner, id)` | `FOUND`, `NOT_FOUND` | |
| `listSessions(owner, page)` | `PAGE`, `INVALID_CURSOR` | Newest first, excluding sessions being deleted. Cursors are opaque and bound to the owner. |
| `renameSession(owner, id, title, now)` | `FOUND`, `NOT_FOUND` | Allowed in any readable state, including `COMPLETED`. |
| `allocateStreamEpoch(owner, id)` | `ALLOCATED`, `NOT_FOUND`, `STATE_CONFLICT` | From `CREATED` or `STREAMING` only. Increments the epoch and sets `STREAMING`. Concurrent calls never share an epoch. |
| `saveSegments(owner, id, segments, now)` | `PROCESSED` (per-item `SAVED` / `DUPLICATE` / `REJECTED`), `NOT_FOUND`, `STATE_CONFLICT` | Only while `STREAMING`. An epoch above the current one is `EPOCH_NOT_ISSUED`; an earlier issued epoch is accepted. Same identity and content is `DUPLICATE`; same identity, different content is `IDENTITY_CONFLICT`. **Never overwrites.** Each segment is its own conditional write, so a batch is not all-or-nothing. |
| `listSegments(owner, id, page)` | `PAGE`, `NOT_FOUND`, `INVALID_CURSOR` | Ordered by `streamEpoch`, then `startMs`, then `resultId`. Provenance is always `client-uploaded`. |
| `completeSession(owner, id, now)` | `COMPLETED`, `NOT_FOUND`, `STATE_CONFLICT` | From `CREATED` or `STREAMING`. Idempotent: repeating returns the same session and original `completedAt`. |
| `deleteSession(owner, id)` | `DELETED`, `NOT_FOUND` | Marks `DELETING` first so reads are denied immediately, then removes the session and its segments. Deleting again is `NOT_FOUND`. |

**Proving an adapter matches.** `src/testing/repository-conformance.ts` exports `describeSessionRepositoryConformance(name, createRepository)`. It uses only the public interface. The in-memory fake runs it in `testing/fake-repository.test.ts`; the DynamoDB adapter should run the same call with a factory that returns an empty repository. Passing it means the adapter behaves exactly like the fake the handlers are tested against.

**Fit with the existing development tables** (`docs/aws-storage.md`), to agree with Person 4:

- **Sessions** (`userId` + `sessionKey`): `sessionKey` = session ID suits owner-scoped lookups. Listing newest first needs an index on creation time, or a time-ordered sort key.
- **Segments** (`sessionId` + `segmentKey`): use `segmentKey` = `streamEpoch#resultId`. The current standalone save Lambda writes unconditionally; the adapter must use a conditional put and compare the existing item to tell `DUPLICATE` from `IDENTITY_CONFLICT`.
- **Create idempotency**: no table yet. It can be an extra item in Sessions under a reserved sort-key prefix.
- Segments are keyed by session ID alone, so session IDs must be globally unique (random UUIDs).

## First live-stream smoke-test runtime

`src/smoke-test-lambda.ts` composes the existing handler and real signer with one configured, in-memory session. Build its self-contained Lambda file with:

```bash
npm run bundle:smoke --workspace @live-transcription/api
```

The generated file is `backend/api/dist/smoke/index.mjs`. Put that file at the root of the Lambda upload ZIP and configure the Lambda handler as:

```text
index.handler
```

The bundle contains the runtime dependencies but no credentials or environment values. ZIP creation and AWS deployment remain explicit, approval-gated operations; generated `dist/` and `*.zip` files are ignored by Git.

Required Lambda environment:

```dotenv
ENABLE_SMOKE_TEST_SESSION_REPOSITORY=true
SMOKE_TEST_SESSION_ID=an-opaque-test-session-id
SMOKE_TEST_OWNER_ID=the-cognito-access-token-sub
SMOKE_TEST_LANGUAGE_CODE=en-US
STREAM_URL_EXPIRY_SECONDS=60
```

Lambda supplies `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_SESSION_TOKEN` from the execution role. Do not define, copy, or expose those values yourself. The role needs `transcribe:StartStreamTranscriptionWebSocket`; API Gateway must attach validated Cognito access-token claims.

This runtime is deliberately narrow:

- it accepts exactly one session and owner;
- it implements only the stream-URL route;
- its epoch counter exists only inside one warm Lambda process;
- cold starts or parallel Lambda environments can reset or duplicate epochs; and
- it must be replaced by Person 4's authoritative repository before durable MVP or reconnect claims.

The explicit feature flag prevents accidental startup without acknowledging those limitations. It is sufficient only for a controlled, single-user, short live-caption test.

## What Person 3 can consume

The response shape is `streamUrlResponseSchema` in `@live-transcription/contracts`: `sessionId`, `streamEpoch`, `url`, `expiresAt`, `languageCode`, `mediaEncoding` (`pcm`), `sampleRateHz` (16000), `channels` (1). Expected behavior:

- A new epoch and a freshly signed URL on every request, including reconnects. Epochs only increase, and they may skip numbers (deviation 3).
- `expiresAt` is a connection-start expiry (60 seconds by default), not a stream-duration limit. Request a fresh URL on every reconnect.
- Errors use `{ error: { code, message } }`. The HTTP statuses are placeholders (deviation 5), so branch on `code`, not on the status.
- A development smoke endpoint exists outside the repository. Its base URL and resource identifiers are environment-specific and must not be committed; consumers build against the schema and configure the URL locally.

## Commands

From the repository root:

```bash
npm ci
npm run build --workspace @live-transcription/contracts   # required before the tests; see deviation 11
npm run typecheck --workspace @live-transcription/api
npm run test --workspace @live-transcription/api          # or: npx vitest run backend/api
npm run build --workspace @live-transcription/api         # also rebuilds contracts first
```

Root `npm run check` stops at `format:check` in a Windows checkout with CRLF line endings; see deviation 18.

## AWS smoke evidence and remaining gaps

The 2026-11-07 `us-east-2` development smoke verified, for one invocation and browser stream, that API Gateway passed real Cognito access-token claims (including `token_use`), Lambda runtime-role credentials produced a usable URL, the host-only signed-header choice and observed session-token encoding were accepted, the IAM action authorized connection, and Transcribe accepted `media-encoding=pcm` at 16 kHz mono. No URL, token, owner ID, account ID, API ID, or transcript is recorded here.

Still unverified: URL connection attempts near/after the 60-second expiry; URL construction across a wider sample of temporary session-token characters; cold starts and parallel Lambda environments; deliberate reconnect/fresh-epoch behavior; rate/capacity enforcement; multi-user isolation; the one-hour run; and production monitoring/cleanup. The automated tests remain fake-backed and cannot replace those checks.

## Deviations and assumptions

Each item departs from, or fills a gap in, an existing rule or document. The reason is given so a future agent can decide whether to keep it.

1. **Epoch allocation lives inside `SessionRepository`, not in a separate interface.** The task description listed "stream-epoch allocation" as its own interface. As two calls, "check the state" and "allocate the epoch" can race, letting two requests both pass the check. One atomic call avoids that. A separate allocator would still have to run in the same transaction.
2. **Issuing a URL moves `CREATED` to `STREAMING`.** `API_CONTRACTS.md` only says "authorize a new stream epoch". The move happens in the same atomic step as the allocation, so a session shows `STREAMING` after its first URL even if the browser never connects. An alternative is to move on the first accepted segment upload. Undecided.
3. **Epochs can be skipped.** The epoch is allocated before the language check and before signing, because the session language is only known after the repository call. A signer failure or unsupported language therefore consumes an epoch. Epochs are monotonic, not contiguous; consumers (stale-epoch rules, UI) must not assume no gaps.
4. **`token_use` must be exactly `access`.** Missing values and ID tokens are rejected. The development smoke observed the expected real Cognito/API Gateway access-token claim shape; keep the backend check.
5. **HTTP status mapping is a placeholder** in `src/http/responses.ts`: 401, 404, 400, 409, 429, 503 for `CAPACITY_LIMIT`, 502 for `SIGNING_FAILED`, 500. The contract leaves the mapping undecided. It is a single table.
6. **An unsupported session language returns `INVALID_INPUT` (400).** It is arguably a server configuration problem rather than a client one; alternatives are `STATE_CONFLICT` or `INTERNAL_ERROR`. The approved language list is undecided (`allowedLanguageCodes` is configuration).
7. **The rate limiter and logger have silent defaults.** The default limiter allows everything and the default logger records nothing. `RATE_LIMITED` and `CAPACITY_LIMIT` come only from an injected limiter, and no real limiter exists because the limits are undecided (decision queue blocker 3). A production logger still has to be written and must accept only allow-listed event names and error codes, as `Logger` enforces.
8. **`expiresAt` is rounded down to whole seconds,** so it is never later than the real expiry. The response carries `expiresAt` only, as the spec lists, so a client with a skewed clock can misjudge it; clients should treat a rejected connection as "request a new URL".
9. **New dependencies in this workspace:** `@smithy/signature-v4`, `@smithy/protocol-http` and `@aws-crypto/sha256-js`, installed with `--ignore-scripts`. They are AWS-maintained and are what the AWS SDK itself uses. Signing by hand is easy to get subtly wrong, and AWS's guide recommends SDKs over hand-rolling. No ADR was written: the standards require one for overlapping libraries, and none overlap. `npm audit` for this workspace reports 0 vulnerabilities; the repository's 10 existing moderate findings are in the lint tooling, untouched here.
10. **Hand-written API Gateway event types** instead of `@types/aws-lambda`, to avoid another dependency. They cover only the fields the handler reads.
11. **Contracts resolve differently in typecheck and tests.** Typecheck maps `@live-transcription/contracts` to its source with `paths`, as the frontend does. Vitest resolves it through `node_modules` to the built `dist/`, so contracts must be built before testing (as the frontend's `pcm-worklet` test already requires). A stale `dist/` can make the two disagree. The `build` script rebuilds contracts first because the root workspace order builds `backend/api` before `packages/contracts`. Two cleaner fixes would edit shared files and were not made: a Vitest alias to the contracts source in the root config, or TypeScript project references.
12. **Test fakes live in `src/testing/`.** They are not named `*.test.ts`, so `tsconfig.build.json` excludes the folder explicitly.
13. **The current entry points support development smoke tests.** `smoke-test-lambda.ts` uses non-durable single-process state for the first controlled stream. `src/save-segment/index.mjs` records the standalone Console-managed DynamoDB save Lambda. The production entry point still needs Person 4's adapter and accepted Region/language configuration.
14. **Automated-test Region and language are synthetic.** Unit tests use `us-east-1` and `en-US`; the manual development smoke used `us-east-2` and `en-US`. That does not establish the final Region/language policy.
15. **IAM scope.** The AWS example grants `transcribe:StartStreamTranscriptionWebSocket` on `Resource: "*"`. Compensating controls are the owner check, short expiry, rate limits and monitoring; see `docs/security.md`.
16. **The `test` script runs the root Vitest config** filtered to this workspace (`vitest run --root ../.. backend/api`), because Vitest is configured once at the root.
17. **The signing time is read once per request** and also used for `expiresAt`, so the signature and the reported expiry agree.
18. **`npm run check` fails at its first step in this Windows checkout.** `format:check` flags files with CRLF line endings (`core.autocrlf=true`, while `.editorconfig` asks for LF). Run the steps separately: `npx prettier --check . --end-of-line auto`, `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`. A `.gitattributes` with `* text=auto eol=lf` would fix it for everyone but changes every checkout, so it was not added.
19. **The repository interface is split.** `StreamEpochRepository` (`allocateStreamEpoch` only) is extended by the full `SessionRepository`. The stream-URL handler and the smoke-test adapter depend only on the narrow slice, so adding methods did not break the smoke-test adapter or other teams' tests.
20. **A session being deleted is `NOT_FOUND`, not `STATE_CONFLICT`.** Earlier the stream-URL handler answered `STATE_CONFLICT` for `DELETING`; the agreed repository rule treats deletion as making the session unreadable, so every operation now returns `NOT_FOUND`. The stream-URL test was updated to match.
21. **Proposed defaults, pending team agreement:** segments are accepted only while `STREAMING`; completion is allowed from `CREATED` (an empty session); rename is allowed in any readable state; deleting an already-deleted session is `NOT_FOUND`; the create idempotency key travels in the `Idempotency-Key` header with a hash of the request body as the fingerprint.
22. **Conflicting segment reuse is per item.** The repository reports `IDENTITY_CONFLICT` for one segment rather than failing the whole batch. ADR-012 and `API_CONTRACTS.md` describe a whole-request `STATE_CONFLICT`; the handler can still map to that if the team chooses it. This remains the open contract item recorded in `packages/contracts/README.md`.
23. **A batch save is not atomic across segments.** Each segment is its own conditional write, matching the per-item results. If a session completes mid-batch, some segments of that batch may already be stored.
24. **A create replay returns the originally created session,** even if it was renamed or deleted since. This matches "repeat returns the original response"; revisit if the team wants replays to reflect current state.
25. **Create returns `201` for both a new session and a replay,** with an identical body, so a retry is indistinguishable from the first success. No extra "replayed" header is sent.
26. **A reused idempotency key with a different request returns `409 STATE_CONFLICT`.** The contract's error list has no dedicated idempotency code; adding one would be a contract change.
27. **`Idempotency-Key` format is restricted** to 1–128 characters from `[A-Za-z0-9._:-]`. A UUID fits. The contract leaves exact syntax to schema review, so this is a proposal.
28. **Body parsing moved to `http/request.ts`.** The stream-URL handler now uses the shared `readJsonBody`; its tests pass unchanged. How long idempotency records are kept is undecided (a repository concern).
29. **Shared route plumbing lives in `http/handler.ts`.** `createRoute` authenticates first, gives each route `reject` and `admit`, and turns any thrown error into a safe `INTERNAL_ERROR`. Every route now uses it; the existing route tests pass unchanged.
30. **Reads go through the rate limiter,** like writes, for consistency and to bound database cost.
31. **Unknown query parameters are rejected** with `400`, matching the strict schemas. A malformed or foreign cursor is also `400 INVALID_INPUT`, not 404.
32. **The detail view is two repository calls, not one snapshot.** A session deleted between them yields a safe 404; a transcript slightly behind a concurrent save is acceptable for reading.
33. **Test helpers must live in `src/testing/`.** Only that folder and `*.test.ts` files are excluded from the build; a helper elsewhere would ship in `dist/` and import Vitest.
34. **The segment upload's `Idempotency-Key` is required but not stored.** `API_CONTRACTS.md` requires it; per-segment identity already makes retries safe, so a request-level record would add storage without protection. Visible effect: a retried batch reports `DUPLICATE` where the first attempt reported `SAVED`; both mean durable.
35. **A segment batch always returns `200` with per-item results,** even when some are rejected. Whole-request errors are reserved for authentication, invalid input, `404` and `409`.
36. **The per-item `IDENTITY_CONFLICT` is kept** (see entry 22); `API_CONTRACTS.md` describes a whole-request `STATE_CONFLICT`. Still an open team decision.
37. **The upload body is capped at 64 KB** before parsing (25 finals of up to 2,000 characters plus JSON overhead).
38. **The `Idempotency-Key` check is shared** (`readIdempotencyKey` in `http/request.ts`), used by create and segment upload.
39. **Complete, rename and delete take no `Idempotency-Key`.** `API_CONTRACTS.md` requires one only for create and segment upload, and these operations are naturally safe to repeat.
40. **Success codes:** complete `200`, rename `200`, delete `204` with an empty body. Like every status in this workspace, these await the team's status-code decision.
41. **A body on `DELETE`, or any field on `complete`, is `400`,** matching the strict schemas used everywhere else.
42. **One Lambda for all routes, routed by `routeKey`.** Simpler to deploy and configure than eight functions, and handlers are unchanged if the team later splits them (each is already a standalone `RouteHandler`). Trade-off: one IAM role holds both Transcribe and DynamoDB permissions.
43. **The production entry point refuses to start without a durable repository.** `createRepository` throws until Person 4's adapter is plugged in, so the non-durable fakes can never be deployed by accident. The smoke-test Lambda is untouched and still works for stream tests.
44. **No rate limiter in production yet.** Every request is admitted; API Gateway's stage throttling is the only limit until per-user limits are decided.
45. **Unknown routes return `404 NOT_FOUND` with "Route not found."** and log the new allow-listed event `route_not_found`. With correct infrastructure this never happens; it guards misconfiguration.
46. **`ALLOWED_LANGUAGE_CODES` serves both create-session and stream-URL,** so a session can only be created in a language it can stream in. The final list remains a team decision.

## Next tasks

Every Phase 1 route and the production entry point exist. Next: Person 4's DynamoDB adapter passes the conformance suite and is plugged into `createRepository`; infrastructure configures the eight `ROUTE_KEYS` against the bundled Lambda; then an AWS acceptance run of the whole browser journey. The smoke deployment stays only as a bounded development aid.
