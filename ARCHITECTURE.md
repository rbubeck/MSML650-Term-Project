# CloudScribe architecture

This diagram shows the implementation on the diarization branch. Deployment evidence and the remaining verification work are recorded in the [release guide](docs/team/RELEASE_GUIDE.md).

## Live transcription and storage

```mermaid
flowchart TB
  subgraph Client["Web app"]
    H["Amplify Hosting"] --> B["CloudScribe browser"]
    B <-->|Sign-in and profile name| C["Amazon Cognito"]
  end

  subgraph Streaming["Live audio"]
    M["Transcribe stream · microphone<br/>Plain mono"]
    S["Transcribe stream · meeting audio<br/>Mono with speaker diarization"]
  end

  subgraph Control["Authenticated control API"]
    G["API Gateway HTTP API<br/>Cognito JWT authorizer"]
    L["Shared control Lambda<br/>Sessions, signing, finals, History, summaries"]
    G --> L
  end

  B <-->|PCM and captions| M
  B <-->|PCM and speaker turns| S
  B <-->|HTTPS · recording, History, summary request and response| G
  L <-->|Session state, stream epochs, acknowledged finals| D[("DynamoDB<br/>Sessions and Segments")]
  L <-->|Converse · completed transcript and summary| N["Amazon Bedrock · Nova Lite<br/>Ohio · us-east-2"]
  L <-->|Transcript exports and saved summaries| P[("Private S3<br/>transcripts/ and summary/")]
  G -.->|Access logs and metrics| W["CloudWatch"]
  L -.->|Application logs and metrics| W
```

Solid lines show implemented application paths. Dashed lines show observability. The browser sends PCM directly to Amazon Transcribe over WebSockets. The control Lambda authorizes each stream and returns a short-lived signed URL.

## Recording modes and speaker labels

| Mode | Streams | Transcript headings |
| --- | --- | --- |
| Microphone | One plain mono microphone stream | The current Cognito profile name, with **You** as the fallback |
| Group meeting | One plain mono microphone stream and one mono stream for shared audio | Profile name for the microphone. **Speaker 1**, **Speaker 2**, and so on for attributed meeting audio. **Meeting audio** is the fallback. |

The browser assigns meeting speaker numbers in transcript order from provider labels. Each connection has its own stream epoch. Reconnect issues a new epoch and allocates new meeting speaker numbers for that connection. The browser aligns the streams approximately using the first PCM chunk from each stream and the provider’s relative timestamps. Both modes use one logical application session.

## Saving and reopening

1. The browser creates an owned session and requests a signed URL for each selected audio input. Group meeting requests diarization for the shared audio connection automatically.
2. Transcribe sends partial and final results to the browser. The browser displays partials immediately and submits finals with their stream epoch, result ID, audio source, timing, and any speaker turns.
3. Lambda derives the owner from the validated Cognito token. It checks ownership and session state, writes the finals idempotently, and returns the acknowledgment that drives the UI’s **Saved** state.
4. Stop ends the provider streams and waits for final uploads. Completion assembles a private S3 text export. The export uses **Microphone** for local speech and numbered meeting speakers.
5. Transcript Library reads the owned session and acknowledged finals from DynamoDB. Microphone headings use the current profile name at display time. Session rename and delete also use the owner-checked control API.

## Transcript summaries

1. Transcript Library calls `GET /v1/sessions/{sessionId}/summary` with the Cognito access token. Lambda checks ownership and completion in DynamoDB, then reads the saved summary from private S3.
2. When the user clicks **Summarize**, the frontend sends an empty-body POST to the same path. For a session without a saved summary, Lambda assembles acknowledged finals from DynamoDB and sends the text to Amazon Bedrock Converse in Ohio.
3. Lambda saves Nova Lite’s plain-text output to `summary/<sessionId>.txt` before returning it. Reopening the transcript displays the saved summary. Deleting the transcript removes both S3 objects.

See the [summary API contract](API_CONTRACTS.md#transcript-summary) and [AWS rollout steps](docs/runbooks/shared-control-lambda.md#enable-transcript-summaries).

## Trust and durability

- Cognito stores the profile name. Transcript records store source and speaker metadata. The browser applies the profile name when rendering microphone captions.
- Signed URLs are sensitive bearer capabilities. The Lambda signs them with its runtime IAM role. URL expiry governs when the WebSocket can open.
- The API treats final text and attribution received from the browser as client-uploaded content. DynamoDB is the source of truth for History. S3 holds a completion export.
- Raw audio, interim captions, transcript content, tokens, presigned URLs, and personal data stay out of routine logs and metric dimensions. Raw audio and interim captions stay out of transcript storage.
- A reconnect keeps the same application session and issues a fresh stream epoch for each selected source. One-hour continuity and the combined hosted rollout remain release verification work.

Recorded-file transcription and shared rooms are deferred.
