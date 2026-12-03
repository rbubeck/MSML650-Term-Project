# ADR-013: Shared Session Control Lambda

Status: Authorized for implementation by the project requester. Affected-owner review is pending before deployment.

Owners: Persons 2 and 4, with Persons 1 and 3 reviewing the shared contract and Person 5 reviewing acceptance coverage.

## Context

The control HTTP API can send both the signing and segment-upload routes to one Lambda using payload format 2.0. The existing Lambda entry point only composes a signer with a fixed-owner, process-local repository. The standalone segment writer uses a different request shape and unconditionally writes segment items. The replacement must support durable state shared by session creation, signing, and uploads.

## Decisions

- Dispatch by exact API Gateway `routeKey` to create-session, stream-URL, and segment-upload handlers. Reject unknown routes. Each handler validates Cognito access claims and derives ownership from `sub`. Keep the existing signer artifact and configuration available for rollback.
- Reuse the existing Sessions (`userId`, `sessionKey`) and Segments (`sessionId`, `segmentKey`) key schemas after verifying the deployment inventory. Generate globally unique application session IDs on the server. Create sessions in `CREATED` with epoch zero. Update owner-scoped session state and allocate an epoch atomically. Persist successful issuance before returning a URL, so an allocation followed by a signing failure cannot authorize an upload. Never store the URL.
- Upload through `POST /v1/sessions/{sessionId}/segments`. Validate the shared Zod batch with the session ID from the path and the idempotency key from the header. Accept finals from any successfully issued epoch while the session is open. Check the session's writable state and ownership atomically with each durable save. Store client-uploaded provenance and distinguish identical retries from conflicting reuse of `(sessionId, streamEpoch, resultId)`.
- A conflict returns HTTP 409 `STATE_CONFLICT` for the entire batch and writes nothing. Successful responses use only `SAVED` and `DUPLICATE`; the existing shared draft schema still accepts `REJECTED` for compatibility. The request key accepts 1–128 ASCII letters, digits, dots, underscores or hyphens. Conditional receipts live for 24 hours and are written in the same transaction as the corresponding session or finals. Expiration is enforced in code; DynamoDB TTL on `expiresAt` handles cleanup. Use current shared schema bounds and return HTTP 201 for create and 200 for sign and save.
- Session keys are generated UUIDs. Issued epochs and receipts share the Sessions table under reserved `epoch#` and `receipt#` sort-key prefixes. Future history reads select session records only. Session deletion must account for associated epoch and receipt items. Final keys use `final#<epoch>#<result-id-hash>` to stay distinct from standalone storage records. Existing smoke rows do not establish durable authorization.
- Build a versioned replacement artifact and use a scoped Lambda execution role. Configure the stage, JWT authorizer, and invoke permissions for the three routes. Wire the browser after the handlers are ready. Continuous audio still goes directly to Transcribe.

## Acceptance for this change

- Simulated callers create, sign, and save against one repository. A second caller sees the same response for a foreign session as for a missing session.
- Identical create and save retries return the previously accepted result. Conflicting retries, unissued epochs, and uploads to closed sessions are rejected.
- Concurrent signing requests receive distinct epochs. A signing failure never makes its allocated epoch eligible for saving. An unexpected route never invokes the signer or storage.
- Normal tests use injected fakes and make no AWS calls. The deployment handoff identifies the bundle, required settings and permissions, and the rollback target.

Frontend wiring, history, completion, deletion, reconnect acceptance, and the one-hour test are separate integration steps.
