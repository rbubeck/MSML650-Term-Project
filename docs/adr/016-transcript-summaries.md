# ADR-016 On-demand transcript summaries

Status proposed for affected-owner review. Backend implementation requested on the feature branch.

- Add an authenticated POST endpoint for an owned, completed transcript. Read the same DynamoDB finals used for completion so the caller supplies only a session ID. Summarization succeeds independently of the S3 export.
- Use Amazon Bedrock Converse with Amazon Nova Lite in Ohio. Send only the assembled transcript and fixed summarization instructions. Treat transcript text as data and give the model no tools. Keep model input and output out of routine logs and model invocation logging.
- Return a short, plain-text summary with key points and supported action items. The first version generates on request and does not persist summaries. It adds no tables or migrations.
- Bound the transcript bytes, output tokens, and inference request time. For long transcripts beyond the input limit, return a clear error rather than silently dropping content. Gate inference behind explicit Lambda configuration and use a scoped IAM grant.
