# Contributing — Option A Phase 1

Read `AGENTS.md` and the [CloudScribe Integration and Deployment Guide](docs/team/RELEASE_GUIDE.md) before starting. Use the architecture, API contracts, accepted ADRs, and area README for implementation details.

## Collaboration

Build against the shared Zod schemas and deterministic fakes. Coordinate changes to consumed interfaces with the affected owners.

- Use short-lived `feat/frontend-*`, `feat/auth-*`, `feat/direct-stream-*`, `feat/storage-*`, `feat/eval-*`, or `docs/*` branches.
- Keep one owner area per PR where practical and request affected-owner review for public contracts or lifecycle changes.
- Do not invent local session states, errors, stream URL shapes, or final identities.
- Provider EventStream belongs in `packages/stream-client`; application JSON belongs in `packages/contracts`.
- Preserve evaluation artifacts and never commit credentials, signed URLs, private audio/transcripts, or environment files.
- Do not add recorded uploads, exports, summaries, or production infrastructure to Phase 1.

Run `npm run check` before TypeScript handoff and report the exact commands/results. Local tests use fakes. AWS resource creation and paid/one-hour tests require explicit approval, a named account/Region, cost bound, and cleanup plan.

The repository currently has no automated GitHub workflow or PR template. Restore those as a focused governance change before calling local checks an enforced merge gate.
