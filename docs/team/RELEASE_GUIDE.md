# CloudScribe Integration and Deployment Guide

Updated December 2, 2026. Use this guide for current status, ownership, and release criteria. A user should be able to create and confirm their own account, sign in, transcribe live audio, save final text, sign out, then sign back in and reopen the transcript from History. Each account sees only its own transcripts.

## Architecture

[View the current CloudScribe architecture diagram](../../ARCHITECTURE.md#live-transcription-and-storage). It shows Amplify and Cognito, the separate microphone and meeting audio streams, and how accepted finals reach DynamoDB, Transcript Library, private S3 exports, and on-demand Bedrock summaries.

## Current status

| Area | What exists | What remains |
| --- | --- | --- |
| Accounts | The frontend implements Cognito sign-up, confirmation, sign-in, sign-out, and password reset. The development workflow has used an existing Cognito account. | Verify a brand-new account from confirmation through a second sign-in on the hosted build. Confirm the intended registration policy. |
| Live recording | Browser audio goes directly to Amazon Transcribe. The create, stream URL, and final-upload routes share a Lambda and a DynamoDB session model. A development browser run showed multiple saved final rows under one session and one stream epoch. | Verify the same flow from the approved hosted build, including supported capture modes, stop, and recovery. A successful local browser run does not establish which frontend build is hosted. |
| Frontend builds | The working tree includes the switch from a fixed session ID to create → sign → upload, with retryable saves and visible acknowledgments. Amplify Hosting has a development app and branch. | Review and publish the frontend integration and its matching lockfile, build from a clean checkout, and capture the exact commit and deployed job. Hosted deployment of that build is unverified. |
| Completion and history | The backend includes a completion handler and an S3 transcript export implementation. The frontend stops recording and settles uploads. | Connect Stop to completion, implement authenticated list/detail, and replace mock-only History. Verify sign-out clears private UI state. Confirm the deployed Lambda and export configuration before testing. |
| Deletion and release evidence | The shared Lambda includes owner-scoped deletion. Fake-backed tests and earlier development evidence exist. | Wire deletion in the frontend and verify reread denial under ADR-011. Rename is implemented and requires the deployed [PATCH route and CORS configuration](../runbooks/shared-control-lambda.md#enable-transcript-rename). Complete two-user isolation, reconnect, privacy, and the approved one-hour session before claiming full ADR-011 acceptance. |

## What a saved transcript is

A session is one logical recording. Reconnection creates a new stream epoch within that session. DynamoDB stores each acknowledged Amazon Transcribe final as a separate segment. For new recordings, browser timing offsets align concurrent streams on one approximate recording timeline. Transcript Library pages through accepted finals and shows them as one transcript. Older recordings without timing offsets use stream epoch and provider start time. The API derives ownership from the Cognito access token's `sub` and treats foreign resources the same as missing ones. Final text is client-uploaded content. Partial captions and raw audio stay out of storage.

**DynamoDB is the source of truth for ownership and History.** The backend includes an S3 exporter that writes an assembled text file on completion. Review [ADR-014](../adr/014-transcript-export.md) and verify the private bucket, retention, deletion, and failure behavior before releasing that path. The current completion handler requires export configuration. Keep buckets private and keep cloud identifiers, tokens, URLs, and transcript content out of Git and release evidence. See the [storage handoff](../aws-storage.md) and [ADR-011](../adr/011-phase-1-live-mvp.md).

## Remaining work by developer

| Owner | Next work | Handoff and evidence |
| --- | --- | --- |
| **Person 1 · Frontend and hosting** | Review and publish the create/sign/save changes. Wire Stop to completion after the provider ends and saves settle. Add authenticated History list and detail, render all pages in order, and reset transcript state on sign-out and account changes. Add delete and rename UI as their handlers land. Build and publish to the approved Amplify development branch. | Give Person 5 the deployed URL privately, Git revision, supported browser/source modes, and the visible behavior for saving, retry failures, History, and sign-out. Review streaming changes with Person 3 and API consumption with Person 2. |
| **Person 2 · Authenticated API** | Verify the merged completion and deletion handlers. Implement owner-scoped list and detail for History and return paginated acknowledged finals. Verify the deployed rename route and the title after refresh. Enforce ownership and lifecycle on every shared control API route. | Give Persons 1 and 5 typed examples, expected errors and ordering, and the reviewed Lambda artifact. Review storage operations with Person 4 and contract changes with affected owners. |
| **Person 3 · Streaming** | Verify the browser sends PCM directly to Transcribe, preserves session ID across reconnect, requests a fresh epoch, and forwards the last final before Stop settles. Review capture and cleanup for microphone, system audio, and dual-source capture if enabled. Verify queues and stream errors over the target duration. | Give Persons 1 and 5 deterministic disconnect and final-drain fixtures, supported browser/source behavior, and clear interruption expectations. |
| **Person 4 · Persistence and AWS** | Verify the active Sessions and Segments tables and agree on the smallest queries for list and detail. Implement or review transactional completion, owner-scoped history and deletion, and ensure deletions address epoch and receipt records. Update the shared Lambda role for only the required operations. Verify API routes, JWT auth, stage, invoke permissions, CORS, Amplify access, log retention, rollback, and receipt TTL. Document S3 separately for review. | Give Persons 2 and 5 a private deployment inventory, approved AWS test configuration, and deletion/retention and rollback details. Coordinate hosted CORS with Person 1. |
| **Person 5 · Integration and release verification** | Extend fake-backed tests through complete → sign out → sign in → list/detail. Check multiple segments, pagination, late finals, retry/conflict, two-user isolation, reconnect, delete denial, and privacy. Run the agreed deployed checklist and document the one-hour test after explicit approval. | Share the tested commit and deployment, browser, Region, durations, counts, and limitations. Keep credentials, resource identifiers, signed URLs, audio, and transcript text out of evidence. |

Person 2 and Person 4 settle the completion and paginated read contracts and storage behavior first. Person 1 can prepare History against the shared schemas and fakes in parallel. Person 3 and Person 5 own the connection and persistence regression checks while the read path is wired. Each handoff records changed interfaces, actual checks, AWS actions, open assumptions, and affected-owner review.

## Deployment order

1. Finish the shared API and repository changes for completion and History. Run the local create → sign → save → complete → history journey with fakes and cover ownership and failure cases. Run `npm run check` on the intended release revision and record the results.
2. Deploy the reviewed shared Lambda to the approved development environment. Preserve the previous version for rollback. On the existing control HTTP API, attach the implemented `/v1` routes with Cognito JWT authorization, payload `2.0`, and route-scoped invoke permission. Verify the execution role, DynamoDB configuration, and stage deployment. Use the [Lambda deployment runbook](../runbooks/shared-control-lambda.md) for build and configuration details.
3. Build the frontend from the same reviewed release revision and publish `frontend/dist` to the Amplify development branch. Provide the control API stage URL and public Cognito settings in the ignored build environment. Allow the exact frontend HTTPS origin in CORS, with the deployed methods and `authorization`, `content-type`, and `idempotency-key`. See the [frontend build instructions](../../frontend/README.md).
4. Verify the hosted application with the checks below. Use the approved account and Region, consenting participants or synthetic audio, a bounded test budget, and a named rollback and cleanup owner. Record failures before expanding access. See [AWS testing and release evidence](../runbooks/aws-development-testing.md).

## Speaker diarization and saved audio-source labels

This feature is implemented on the feature branch and awaits affected-owner review and live AWS verification. See [ADR-015](../adr/015-live-speaker-attribution.md).

1. In Ohio (`us-east-2`), deploy the shared control Lambda from the reviewed revision before deploying the frontend. Use the existing API integrations, Lambda role (including `transcribe:StartStreamTranscriptionWebSocket`), DynamoDB tables, and `TRANSCRIPTS_BUCKET`. Speaker labels are enabled in the signed WebSocket request. No AWS console toggle, additional IAM grants, or DynamoDB migration is required. [Lambda deployment runbook](../runbooks/shared-control-lambda.md) · [Amazon Transcribe speaker partitioning](https://docs.aws.amazon.com/transcribe/latest/dg/diarization.html#diarization-streaming)
2. Deploy the matching Amplify frontend. The GitHub Actions workflow deploys the frontend on `main` when `CLOUDSCRIBE_DEPLOY_ENABLED` is `true`. Keep the previous Lambda version and frontend artifact available for rollback. If reverting both, roll back the frontend first.
3. In **Microphone** mode, verify the profile name appears on the live transcript and in History. In **Group meeting**, share a tab with two consenting speakers and verify **Speaker 1**, **Speaker 2**, and the profile name appear in recording-time order. Group meeting uses two mono streams, which can increase billed audio usage. Stop and compare History with the new S3 export, where the local speaker is labeled **Microphone**. Reconnect and verify new meeting speaker numbers are allocated. Older exports retain their original contents.

## Transcript summaries

Transcript Library can generate and reopen owner-scoped summaries for completed recordings. Lambda saves them in the existing private bucket under `summary/`. Rollout requires the Lambda role's S3 grants, the GET summary route, and the updated Lambda and frontend. See the [summary API contract](../../API_CONTRACTS.md#transcript-summary) and [AWS rollout instructions](../runbooks/shared-control-lambda.md#enable-transcript-summaries).

## Release checks

| Check | Pass condition |
| --- | --- |
| New user | A new user signs up, confirms the account, and signs in through the hosted application. |
| Record and save | Start creates an owned session. Live captions appear. The browser shows **Saved** only after acknowledgment. Stop settles finals and the API marks the session complete. |
| Sign out and reopen | Sign out, then sign in again in a fresh tab or browser profile. History lists the saved session and opens one ordered transcript with the acknowledged text. |
| Second account | A second user sees only their own sessions. Direct detail, signing, save, completion, rename, and delete requests targeting the first user's session are denied as missing when those routes are deployed. |
| Retry and reconnect | Identical save retries produce one segment, conflicts preserve original text, and a forced disconnect uses a new epoch on the same session. |
| Deletion and privacy | The owner can delete the session and subsequent reads are denied. Routine logs contain no tokens, signed URLs, audio, transcript text, or personal identifiers. |
| Duration | The separately approved one-hour run keeps the logical session and acknowledged finals across reconnect, with bounded buffering and documented limitations. |

The sign-in-to-history flow is the immediate deployment milestone. Use the remaining checks to close out ADR-011 and record the scope of any controlled pilot.
