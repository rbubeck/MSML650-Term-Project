# Architecture Decision Register

| ADR | Status | Scope |
|---|---|---|
| [008](008-runtime-contract-schemas.md) | Accepted | Zod 4 is the source for structured application contracts |
| [009](009-shared-typescript-toolchain.md) | Accepted | Shared Node/npm/TypeScript baseline |
| [010](010-option-a-migration.md) | Accepted for direction | Direct browser-to-Transcribe topology and removal of Option B |
| [011](011-phase-1-live-mvp.md) | Accepted for Phase 1 | Minimum integrated live MVP, ownership, and deferred features |
| [012](012-continuous-transcript-and-pause.md) | Proposed | Continuous document presentation and pause/resume semantics |
| [013](013-shared-session-control-lambda.md) | Authorized for implementation; deployment review pending | Shared Lambda routing and durable session/segment integration |
| [014](014-transcript-export.md) | Proposed | Export completed transcripts to private S3 storage |
| [015](015-live-speaker-attribution.md) | Proposed | Microphone and system audio diarization, recording timeline and attribution |
| [016](016-transcript-summaries.md) | Proposed | Owner-scoped on-demand transcript summaries via Amazon Bedrock |
| [017](017-session-history-index.md) | Proposed for release | Sparse index and bounded pagination for session History |

Option B ADR-001 through ADR-007 remain in Git history only. New trust-boundary, persistence, recorded-audio, derived-feature, AWS cost, or breaking compatibility decisions require an ADR and affected-owner review.
