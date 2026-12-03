# Phase 1 End-to-End Acceptance

Use the [release guide checks](../../docs/team/RELEASE_GUIDE.md#release-checks) for current acceptance. The complete hosted sign-up, save, sign-out, and reopen journey still needs verification.

After explicit environment and cost approval, verify:

```text
Cognito sign-in
→ create session
→ API-signed URL
→ direct browser WebSocket to Transcribe
→ partial/final captions
→ acknowledged final saves
→ complete
→ sign out and sign back in
→ DynamoDB-backed history
→ delete and deny reread
```

Run a short smoke first. The MVP acceptance then includes one bounded one-hour live session, at least one forced reconnect/new epoch, two-user isolation, duplicate upload, rejected/expired signing, and privacy-safe logs. Record saved live text as client supplied.

Recorded files, S3 exports, summaries, load tests, and production readiness are not Phase 1 acceptance criteria.
