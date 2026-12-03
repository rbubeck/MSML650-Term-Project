# ADR-014 — Save a transcript to S3 on completion

Status: `PROPOSED`. Review with the API, frontend, storage, and evaluation owners before implementation. This extends the product beyond the scope defined by ADR-011.

## Proposed behavior

- The frontend ends capture, waits for its observed finals to be acknowledged, and calls `POST /v1/sessions/{sessionId}/complete`.
- The control Lambda derives the owner from the validated token and conditionally completes the owned session in DynamoDB. New finals cannot commit after completion. Retrying preserves the original completion time.
- The exporter queries every page of persisted final records for that session. It orders them by numeric stream epoch, numeric start time, and result ID, since the deployed segment keys do not encode transcript order. It joins the saved text into one UTF-8 plain-text file.
- The exporter writes to the private transcript bucket under `transcripts/<sessionId>.txt`. DynamoDB remains the source for ownership and history. The bucket name is supplied in the Lambda environment and clients cannot choose the bucket or object key.
- Finish exports inline and returns success after the S3 write and DynamoDB export marker succeed. A completed session without the marker has a pending export. If a write fails, retry Finish against the same session and object key. The conditional S3 write preserves an object created by a prior attempt.
- Deletion hides the session immediately. It removes the S3 file, saved finals, and epoch records, and scrubs the original create receipt while preserving its expiry. An interrupted DELETE resumes cleanup.
- To prevent a late export from restoring deleted text, S3 first creates a private reservation with a random body and no transcript data. The writer checks the session again and uses the reservation's ETag to conditionally write the text. Removing the reservation invalidates that write. A request interrupted while cleaning up a late reservation may leave a content-free object. This design requires a bucket without historical versions.

## Implementation order

1. Add the existing completion contract to the control Lambda on `main`, using its current DynamoDB record layout. Verify completion independently of S3.
2. Review and update the completion contract for an export failure and retry. Add the ordered segment reader and an injectable S3 export writer.
3. Connect deletion to export cleanup and make the export and deletion retry paths safe when they overlap. Verify that the inline export fits within the API timeout for the supported session length.
4. Validate retry, ownership, ordering across reconnects, and deletion locally. Verify the existing bucket configuration and approve the Lambda role and deployment changes before a development smoke test.
