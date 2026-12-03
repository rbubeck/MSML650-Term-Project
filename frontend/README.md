# Frontend — Person 1

Use an ignored `.env.local` for development or `.env.production.local` for hosting, with `.env.example` as a template. Set `VITE_APP_MODE=aws`, `VITE_API_BASE_URL` to the [shared Lambda's API stage](../docs/runbooks/shared-control-lambda.md), and the public Cognito pool, client, and Region values. Include a named stage in the URL if applicable. The fixed `VITE_LIVE_SESSION_ID` is no longer used.

```bash
npm ci
npm run build --workspace @live-transcription/contracts
npm run build --workspace @live-transcription/stream-client
npm run dev --workspace @live-transcription/frontend
```

For hosting, run `npm run build --workspace @live-transcription/frontend` and publish the contents of `frontend/dist` to the approved HTTPS origin. In API Gateway CORS, allow that exact origin and the `Authorization`, `Content-Type`, and `Idempotency-Key` headers.

After audio permission, **Start transcription** creates an owned session before requesting a stream URL. Audio goes directly to Transcribe. Final text is uploaded with the issued epoch and provider result ID. **Saved** requires a matching acknowledgment. **Retry unsaved finals** reuses the original keys. **Reconnect** uses the same session with a new epoch, and **Resume** keeps the paused connection. **Stop** ends capture and waits for outstanding uploads. Cloud completion, history, and deletion still need API handlers.
