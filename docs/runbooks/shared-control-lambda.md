# Shared control Lambda deployment

This artifact handles session creation, stream URL issuance, and final uploads. Review [ADR-013](../adr/013-shared-session-control-lambda.md) with the affected owners and confirm the approved development account, Region, cost bound, and rollback owner before deploying.

## Build and upload

From the repository root with Node 24 and npm 11:

```bash
npm ci
npm run bundle:control --workspace @live-transcription/api
(cd backend/api/dist/control && zip -j cloudscribe-control.zip index.mjs)
```

Upload `backend/api/dist/control/cloudscribe-control.zip` to the approved Lambda. Use Node.js 24.x and `index.handler`. Preserve the current artifact and configuration or publish a rollback version before replacing the working signer. Coordinate the code and configuration update so the API does not serve the new handler with missing settings.

| Environment variable | Development value |
| --- | --- |
| `SESSIONS_TABLE` | Name of the existing Sessions table (`userId` and `sessionKey`, both String) |
| `SEGMENTS_TABLE` | Name of the existing Segments table (`sessionId` and `segmentKey`, both String) |
| `ALLOWED_LANGUAGE_CODES` | `en-US` by default; comma-separated if reviewed |
| `STREAM_URL_EXPIRY_SECONDS` | `60` by default |

Lambda supplies `AWS_REGION` and runtime credentials. The new entry point does not use the fixed owner or smoke session variables. Remove them from the durable configuration after retaining the rollback configuration privately. Existing smoke session rows are not imported. Create a new session through the API.

## AWS wiring

1. On the Lambda execution role, allow `dynamodb:GetItem`, `dynamodb:PutItem`, and `dynamodb:ConditionCheckItem` on the exact Sessions and Segments table ARNs. Allow `dynamodb:UpdateItem` on Sessions only. Retain the existing Transcribe WebSocket signing and CloudWatch logging permissions. [AWS transaction permissions](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/transaction-apis-iam.html)
2. In Sessions, confirm TTL is unconfigured or already uses `expiresAt`. Enable TTL for `expiresAt` following the approved retention policy. Only receipts written by this handler include this attribute. If a different TTL attribute is already active, review existing records and configuration before changing it. The API enforces expiration even without TTL cleanup.
3. In the control HTTP API, attach `POST /v1/sessions`, `POST /v1/sessions/{sessionId}/stream-url`, and `POST /v1/sessions/{sessionId}/segments` to the shared function with proxy payload version 2.0. Attach the verified Cognito JWT authorizer to each route. Verify the Lambda resource policy allows calls from all three routes on the intended API and stage.
4. Allow the approved frontend HTTPS origin, `POST`, and `authorization`, `content-type`, and `idempotency-key` in API Gateway CORS. Deploy to the intended stage if auto-deploy is off. Keep request bodies, bearer tokens, and signed URLs out of logs.

For History, add `GET /v1/sessions` and `GET /v1/sessions/{sessionId}` to the same Lambda integration and Cognito authorizer. Grant the API route-scoped Lambda invoke permission for both paths, allow `GET` in the frontend's CORS methods, and verify the Lambda execution role allows `dynamodb:Query` on Sessions and Segments. Deploy the AWS-mode frontend with the same control API stage URL.

## Enable transcript rename

The frontend sends `PATCH /v1/sessions/{sessionId}` with a JSON body containing `title`. The shared handler updates `title` and `updatedAt` on the existing owner-scoped Sessions item. The Sessions table keys, Segments table, and S3 export object keys stay the same.

1. Confirm the shared Lambda serving the deployed API stage contains the rename handler. If needed, upload the reviewed bundle and update the integration's alias to the new version.
2. In the control HTTP API, create `PATCH /v1/sessions/{sessionId}`. Attach the existing shared Lambda integration (payload version 2.0) and the same Cognito JWT authorizer as the session detail route. Verify the Lambda resource policy permits invocation for this method and path on the target stage. The Lambda execution role already needs `dynamodb:UpdateItem` on the Sessions table for the recording lifecycle. [HTTP API JWT authorizers](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-jwt-authorizer.html) · [Lambda integration permissions](https://docs.aws.amazon.com/lambda/latest/dg/services-apigateway.html)
3. In the HTTP API's CORS configuration, add `PATCH` to the existing allowed methods. Keep the approved hosted origin and allowed headers, including `authorization` and `content-type`. Deploy the stage if auto-deploy is disabled. [HTTP API CORS](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-cors.html)
4. From the hosted app, rename an owned test transcript. In DevTools, confirm the `OPTIONS` preflight advertises `PATCH` and the `PATCH` returns `200`. Refresh and confirm the new title appears in Recent sessions and Transcript Library. A second test account trying to rename that session should receive `404`.

## Enable the Session History index

1. Review [ADR-017](../adr/017-session-history-index.md) and approve the development account, Region, cost bound, and rollback owner. Deploy the reviewed shared Lambda with `SESSIONS_HISTORY_INDEX` unset. Create a test session and verify its `historySortKey` is present.
2. With approved operator credentials for the Sessions table and Region, run `node backend/api/scripts/backfill-session-history-index.mjs` with `AWS_REGION` and `SESSIONS_TABLE` set. Review the dry-run count, rerun with `--apply`, then confirm a repeat dry run finds no remaining eligible items. The operator needs `dynamodb:Scan` and `dynamodb:UpdateItem` for this table.
3. Create the `sessions-by-created-at` global secondary index on the Sessions table. Use String partition key `userId`, String sort key `historySortKey`, and `KEYS_ONLY` projection. Wait for the index to be `ACTIVE`. Grant the Lambda role `dynamodb:Query` on the index and `dynamodb:BatchGetItem` on the Sessions table.
4. Set `SESSIONS_HISTORY_INDEX=sessions-by-created-at` on the Lambda. Refresh History to restart any open pagination cursors. Verify existing and newly created sessions sort newest first, page without duplicates, and disappear after deletion. Unset the variable to roll back indexed reads.

## Enable transcript summaries

1. In Ohio, grant the shared Lambda role `bedrock:InvokeModel` for `arn:aws:bedrock:us-east-2::foundation-model/amazon.nova-lite-v1:0`. Ensure the role can use the account's default Bedrock project as required by Converse. Keep Bedrock text invocation logging off for this deployment so prompts and summaries stay out of logs. [Nova Lite regions](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-amazon-nova-lite.html) · [Converse IAM requirements](https://docs.aws.amazon.com/bedrock/latest/APIReference/API_runtime_Converse.html) · [Model invocation logging](https://docs.aws.amazon.com/bedrock/latest/userguide/model-invocation-logging.html)
2. Before uploading the Lambda bundle, grant its execution role `s3:GetObject`, `s3:PutObject`, and `s3:DeleteObject` on `arn:aws:s3:::<TRANSCRIPTS_BUCKET>/summary/*`. Also grant `s3:ListBucket` on `arn:aws:s3:::<TRANSCRIPTS_BUCKET>` so S3 signals a missing summary with `404`. Keep existing transcript permissions and bucket privacy settings. [S3 GetObject permissions](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html#API_GetObject_Description)
3. Deploy the reviewed Lambda with the existing `TRANSCRIPTS_BUCKET` and `SUMMARY_BEDROCK_MODEL_ID=amazon.nova-lite-v1:0`. The SDK uses the Lambda's Region. With the model variable unset, the API can still retrieve saved summaries. Give Lambda and API Gateway enough time for DynamoDB reads, the 18-second inference deadline, and S3 writes.
4. Add `GET /v1/sessions/{sessionId}/summary` to the existing HTTP API and keep the existing POST on the same path. Use the shared Lambda integration and Cognito JWT authorizer for both methods. Verify Lambda invocation permissions, allow `GET` and `POST` in the existing CORS settings, and deploy the stage if auto-deploy is off. Apply route throttling appropriate to the approved inference budget.
5. Deploy the frontend after the API is ready. With a short synthetic transcript and an approved test budget, select **Summarize** in Transcript Library. Verify `summary/<sessionId>.txt` exists in the bucket, reopening the transcript shows the same summary, a second test account gets `404` from GET, and deleting the transcript removes both objects. Existing sessions can generate a summary when opened. No database migration is required.

## Verify the integrated backend

Use a confirmed Cognito test account and its **access token** in the `Authorization: Bearer …` header. Use the stage invoke URL as the base. Keep credentials and signed URLs out of shell history, logs, and shared evidence.

| Order | Request | Expected result |
| --- | --- | --- |
| 1 | `POST /v1/sessions`, header `Idempotency-Key: <unique-create-key>`, body `{"languageCode":"en-US"}` | `201`, a new `sessionId`, state `CREATED`, epoch `0`. The same key and body replay the original response. |
| 2 | `POST /v1/sessions/<sessionId>/stream-url`, empty body or `{}` | `200`, a short-lived Transcribe URL and the issued `streamEpoch`. |
| 3 | `POST /v1/sessions/<sessionId>/segments`, header `Idempotency-Key: <unique-save-key>`, body `{"segments":[{"streamEpoch":1,"resultId":"synthetic-1","startMs":0,"endMs":500,"text":"Synthetic integration check."}]}` | Use the actual epoch from step 2. Expect `200` with `SAVED`. Repeat the same key and body for the original acknowledgment; repeat with a new key for `DUPLICATE`. |
| 4 | Change the text while reusing the same epoch/result identity; try the upload with a second user's token | Expect `409` for conflicting text and `404` for the foreign session. Verify the original item was preserved. |

## Verify the hosted frontend

Build and deploy the [frontend](../../frontend/README.md) using the control API stage URL and Cognito settings. Sign in, choose an audio source, and select **Start transcription**. In the browser Network tab, confirm that `POST /v1/sessions` returns `201` before `/stream-url` returns `200`. Speak a short synthetic phrase and verify that finals reach `/segments` and the UI shows **Saved** after acknowledgment. Select **Stop** and confirm capture ends, then start again to confirm a new session is created. Keep tokens, signed URLs, and transcript text out of shared evidence. Completion, history, and deletion remain separate changes.
