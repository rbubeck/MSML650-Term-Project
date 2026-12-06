# Phase 1 Application Contracts

API prefix: `/v1`. The shared Lambda implements create, stream URL issuance, segment upload, completion, and deletion. List, detail, and rename describe the target contract. See the [release guide](docs/team/RELEASE_GUIDE.md) for implementation and deployment status.

Zod schemas in `packages/contracts` are the source of truth once implemented. This file fixes the shared Phase 1 semantics so owners do not invent local variants. Amazon EventStream is a provider protocol internal to `packages/stream-client`, not an application WebSocket contract.

## Shared rules

- Every route requires a Cognito access token validated by API Gateway.
- Lambda derives owner identity from validated claims and never accepts `userId` as authorization evidence.
- IDs and cursors are opaque. Foreign resources return the same safe response as missing resources.
- `Idempotency-Key` is required on session creation and final-segment upload. The shared Lambda accepts 1–128 letters, digits, dots, underscores, or hyphens and uses a 24-hour receipt window, as documented in [ADR-013](docs/adr/013-shared-session-control-lambda.md).
- Responses containing a signed URL use `Cache-Control: no-store` and must never be logged or persisted.
- Stable errors use `{ "error": { "code": "STRING_CODE", "message": "safe message" } }`.
- Minimum error codes are `UNAUTHORIZED`, `NOT_FOUND`, `INVALID_INPUT`, `STATE_CONFLICT`, `RATE_LIMITED`, `CAPACITY_LIMIT`, `SIGNING_FAILED`, and `INTERNAL_ERROR`.

## Session model

Phase 1 durable states are:

```text
CREATED → STREAMING → COMPLETED
    └───────────────→ FAILED
any readable state → DELETING → removed
```

Transport states such as connecting, reconnecting, and disconnected are browser-local. A session has a monotonically increasing `streamEpoch`. Reconnect creates a new epoch; it does not create a new application session.

Minimum public session fields:

- `sessionId`
- `title`
- `languageCode`
- `state`
- `streamEpoch`
- `createdAt`, `updatedAt`, optional `completedAt`
- acknowledged final segments or a bounded/paginated segment page

## HTTP surface

| Route | Phase 1 behavior |
|---|---|
| `POST /v1/sessions` | Create an owned `CREATED` live session for an allowed language |
| `GET /v1/sessions` | List the caller's sessions newest first with a bounded cursor page |
| `GET /v1/sessions/{sessionId}` | Return owned session metadata and acknowledged finals |
| `PATCH /v1/sessions/{sessionId}` | Rename an owned session |
| `POST /v1/sessions/{sessionId}/stream-url` | Authorize a new stream epoch and return a short-lived direct Transcribe URL and approved PCM settings |
| `POST /v1/sessions/{sessionId}/segments` | Idempotently save one or a bounded batch of final segments and return acknowledgments |
| `POST /v1/sessions/{sessionId}/complete` | Idempotently complete after the provider stream ends and observed final uploads settle |
| `DELETE /v1/sessions/{sessionId}` | Deny reads and delete the caller's Phase 1 session/final records |

## Stream URL response

The reviewed Zod response must contain only:

- `sessionId`
- newly authorized `streamEpoch`
- sensitive `url`
- `expiresAt`
- approved `languageCode`, `mediaEncoding`, `sampleRateHz`, and `channels`

It never contains an AWS secret key or derived signing key. The initial proposed connection-start expiry is 60 seconds. Reconnect always requests a fresh response.

The optional stream URL body can select stereo channel identification with `{"channels":2}` or mono speaker diarization with `{"speakerDiarization":true}`. The shared request schema rejects combining them. An empty body still requests regular mono.

## Final segment upload

Each final carries:

- `streamEpoch`
- provider `resultId`
- provider-relative `startMs` and `endMs`
- non-empty bounded `text`
- optional `source` of `microphone` or `system`
- optional `speakerTurns` for either audio source, ordered by UTF-16 text offset, with provider-relative `startMs` and an optional zero-based `speaker`. Speaker numbers are scoped to one stream epoch. An absent speaker identifies an unattributed turn.
- optional `streamOffsetMs`, the browser-relative start of the stream used to align concurrent sources. Provider times remain relative to their stream.

The request idempotency key and `(sessionId, streamEpoch, resultId)` prevent retry duplication. A repeated identical upload acknowledges the existing record; conflicting reuse returns `STATE_CONFLICT`. Provider IDs and text help ordering/deduplication but do not prove provider origin.

Successful responses identify each final as `SAVED` or `DUPLICATE` so the UI can mark it `save-acknowledged`. A conflicting batch returns HTTP `409 STATE_CONFLICT` and commits no writes for that request.

The [AWS storage handoff](docs/aws-storage.md) documents the standalone development `POST /segments` smoke endpoint. It accepts one segment with `streamId`, `startTime`, and `endTime` and returns a simple message. The Phase 1 client continues to use `POST /v1/sessions/{sessionId}/segments` and the shared Zod contract. Migration of development test records is `TBD`.

## Completion and history

The browser calls completion only after sending the provider end frame and settling uploads for finals it observed. `COMPLETED` means the API has closed the application session over its acknowledged records; it does not prove the browser uploaded every provider final.

History returns only owner-checked, acknowledged finals with `client-uploaded` provenance. Partials never appear.

With transcript export enabled, completion returns the same session response after the S3 object and export marker are saved. If export fails, the API returns `500 INTERNAL_ERROR`. Calling completion again resumes the export for the same closed session and preserves its original `completedAt`. See [ADR-014](docs/adr/014-transcript-export.md).

Delete hides the session immediately and returns `204` after the transcript export, any saved summary, and session records are removed. If cleanup fails, the owner can retry the same DELETE. Later DELETEs after successful cleanup return `404`. An unexpired create key for the deleted session returns `409` until its original expiry.

## Transcript summary

Both methods at `/v1/sessions/{sessionId}/summary` use the same Cognito access token as History and accept an empty request body. Success returns `200` with `{ "sessionId": "...", "summary": "..." }`, with plain text and `Cache-Control: no-store`.

- `GET` loads the saved summary for an owned completed transcript. It returns `404` when no summary exists.
- `POST` returns the saved summary if one exists. Otherwise it reads acknowledged finals for the owned completed session, generates a summary, and saves it to private S3 before returning success. There is no idempotency header.

- `400` for a body, an invalid ID, or a transcript above 96 KiB after formatting.
- `401` for missing or invalid authentication and `404` for a missing, deleted, or foreign session.
- `409` for a recording in progress or a completed transcript with no saved speech.
- `503` when summary storage is unavailable, or when a new summary is required and inference is disabled or fails. Storage errors return `500`. The UI allows a manual retry.

Keep the Summarize button disabled for that recording while a request is in flight. Use a request deadline that can accommodate the configured API integration time and display the result as text.

## Deferred contracts

Recorded files, stand-alone action items, translations, raw audio, shared sessions, and arbitrary user-profile data remain deferred. Adding them requires an ADR and contract update.

## Schema freeze checklist

Before Persons 1–4 implement handlers/consumers, their shared contract PR must choose field bounds, pagination limit, idempotency-key syntax/expiry, exact error status mapping, and Zod unknown-field policy. Compatible additions remain v1; breaking changes require versioning and migration.
