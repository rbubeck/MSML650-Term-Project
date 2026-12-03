# Authenticated Control API

The shared Lambda entry point is [`src/control-lambda.ts`](src/control-lambda.ts). It dispatches session creation, stream URL issuance, final-segment uploads, completion, and deletion. See the [release guide](../../docs/team/RELEASE_GUIDE.md) for deployment evidence and the remaining History work.

- [`src/routes/stream-url.ts`](src/routes/stream-url.ts) checks the owned session and issues a short-lived Transcribe URL using the Lambda runtime role.
- [`src/http/`](src/http/) handles identity from validated Cognito access-token claims and creates safe HTTP responses.
- [`src/aws/`](src/aws/) contains the DynamoDB, S3, and signing adapters. DynamoDB owns session state and acknowledged finals.
- [`src/testing/`](src/testing/) contains deterministic test fakes. Normal unit and integration tests require no AWS credentials.

## Build and test

From the repository root:

```sh
npm run bundle:control --workspace @live-transcription/api
npm test -- backend/api
```

Use the [API contracts](../../API_CONTRACTS.md) for request and response semantics and the [deployment runbook](../../docs/runbooks/shared-control-lambda.md) for AWS configuration. Use the [Person 2 handoff](../../docs/team/person-2-backend.md) for the History API.

## Development entry points

The fixed-session signer remains available through `bundle:smoke` for the original single-user development path. Its repository is in memory. The standalone [`POST /segments` handler](src/save-segment/index.mjs) has its own request format and documented AWS handoff. The hosted frontend uses the shared control API.
