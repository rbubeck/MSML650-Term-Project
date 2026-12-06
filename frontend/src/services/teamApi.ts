import {
  createSessionRequestSchema,
  renameSessionRequestSchema,
  type RenameSessionRequest,
  type Session,
  sessionDetailSchema,
  sessionPageSchema,
  sessionSchema,
  streamUrlResponseSchema,
  transcriptSummaryResponseSchema,
  uploadSegmentsRequestSchema,
  uploadSegmentsResponseSchema,
  type CreateSessionRequest,
  type SavedSegmentPage,
  type SessionDetail,
  type SessionPage,
  type StreamUrlResponse,
  type UploadSegmentsRequest,
} from '@live-transcription/contracts';

/** Option A control-plane routes. AWS capabilities are never stored by this client. */
export class TeamApi {
  constructor(
    private readonly baseUrl: string,
    private readonly getAccessToken: () => Promise<string>,
  ) {}

  private async request(
    method: string,
    pathname: string,
    body?: unknown,
    key?: string,
    options?: { signal?: AbortSignal; timeoutMs?: number; allowNotFound?: boolean },
  ): Promise<unknown> {
    if (!this.baseUrl.startsWith('https://') && !/^http:\/\/localhost(:\d+)?$/.test(this.baseUrl)) {
      throw new Error('An HTTPS API Gateway URL is required.');
    }
    const token = await this.getAccessToken();
    const timeout = AbortSignal.timeout(options?.timeoutMs ?? 15_000);
    const response = await fetch(`${this.baseUrl}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(key === undefined ? {} : { 'Idempotency-Key': key }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: 'no-store',
      signal: options?.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    });
    if (response.status === 404 && options?.allowNotFound) return undefined;
    if (!response.ok) {
      // Intentionally do not log request/response bodies, credentials, or signed URLs.
      throw new Error(`API request failed (${response.status}).`);
    }
    if (response.status === 204) return null;
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('application/json')) return null;
    return (await response.json()) as unknown;
  }

  async listSessions(cursor?: string): Promise<SessionPage> {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const page = sessionPageSchema.safeParse(await this.request('GET', `/v1/sessions${query}`));
    if (!page.success) throw new Error('The session history response was invalid.');
    return page.data;
  }
  async getSession(sessionId: string, cursor?: string): Promise<SessionDetail> {
    const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : '';
    const response = await this.request(
      'GET',
      `/v1/sessions/${encodeURIComponent(sessionId)}${query}`,
    );
    const detail = sessionDetailSchema.safeParse(response);
    if (!detail.success || detail.data.sessionId !== sessionId) {
      throw new Error('The transcript history response was invalid.');
    }
    return detail.data;
  }
  async getSummary(sessionId: string, signal?: AbortSignal): Promise<string | null> {
    const response = await this.request(
      'GET',
      `/v1/sessions/${encodeURIComponent(sessionId)}/summary`,
      undefined,
      undefined,
      { allowNotFound: true, ...(signal ? { signal } : {}) },
    );
    return response === undefined ? null : parseSummary(response, sessionId);
  }
  async generateSummary(sessionId: string, signal?: AbortSignal): Promise<string> {
    const response = await this.request(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionId)}/summary`,
      undefined,
      undefined,
      { timeoutMs: 35_000, ...(signal ? { signal } : {}) },
    );
    return parseSummary(response, sessionId);
  }
  async getTranscriptSegments(sessionId: string, loaded: SavedSegmentPage, signal: AbortSignal) {
    const segments = [...loaded.items];
    const seenCursors = new Set<string>();
    let cursor = loaded.nextCursor;
    while (cursor) {
      signal.throwIfAborted();
      if (seenCursors.has(cursor)) throw new Error('Repeated transcript cursor.');
      seenCursors.add(cursor);
      const page = await this.getSession(sessionId, cursor);
      segments.push(...page.segments.items);
      cursor = page.segments.nextCursor;
    }
    signal.throwIfAborted();
    return segments;
  }
  async createSession(body: CreateSessionRequest, key: string) {
    const response = await this.request(
      'POST',
      '/v1/sessions',
      createSessionRequestSchema.parse(body),
      key,
    );
    const parsed = sessionSchema.safeParse(response);
    if (!parsed.success) throw new Error('The session creation response was invalid.');
    return parsed.data;
  }
  async renameSession(sessionId: string, body: RenameSessionRequest): Promise<Session> {
    const response = await this.request(
      'PATCH',
      `/v1/sessions/${encodeURIComponent(sessionId)}`,
      renameSessionRequestSchema.parse(body),
    );
    const parsed = sessionSchema.safeParse(response);
    if (!parsed.success || parsed.data.sessionId !== sessionId)
      throw new Error('The rename response was invalid.');
    return parsed.data;
  }
  async uploadFinalSegments(sessionId: string, body: UploadSegmentsRequest, key: string) {
    const request = uploadSegmentsRequestSchema.safeParse(body);
    if (!request.success) throw new Error('The final could not be validated for upload.');
    const response = await this.request(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionId)}/segments`,
      request.data,
      key,
    );
    const parsed = uploadSegmentsResponseSchema.safeParse(response);
    if (!parsed.success) throw new Error('The final save acknowledgment was invalid.');
    return parsed.data;
  }
  completeSession(sessionId: string, unapprovedRequestShape: unknown): Promise<unknown> {
    return this.request(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionId)}/complete`,
      unapprovedRequestShape,
    );
  }
  deleteSession(sessionId: string): Promise<unknown> {
    return this.request('DELETE', `/v1/sessions/${encodeURIComponent(sessionId)}`);
  }
  /** Validated short-lived provider capability. Never log or store the URL. */
  async requestStreamCapability(
    sessionId: string,
    speakerDiarization = false,
  ): Promise<StreamUrlResponse> {
    const response = await this.request(
      'POST',
      '/v1/sessions/' + encodeURIComponent(sessionId) + '/stream-url',
      speakerDiarization ? { speakerDiarization: true } : undefined,
    );
    const parsed = streamUrlResponseSchema.safeParse(response);
    if (!parsed.success || parsed.data.sessionId !== sessionId) {
      throw new Error('The stream authorization response was invalid.');
    }
    if (
      speakerDiarization &&
      (parsed.data.channels !== 1 ||
        new URL(parsed.data.url).searchParams.get('show-speaker-label') !== 'true')
    ) {
      throw new Error('The deployed API did not enable speaker identification.');
    }
    return parsed.data;
  }

  /** Request one 2-channel connection without changing the working mono API. */
  async requestStereoStreamCapability(sessionId: string): Promise<StreamUrlResponse> {
    const response = await this.request(
      'POST',
      `/v1/sessions/${encodeURIComponent(sessionId)}/stream-url`,
      { channels: 2 },
    );
    const parsed = streamUrlResponseSchema.safeParse(response);
    if (!parsed.success || parsed.data.sessionId !== sessionId || parsed.data.channels !== 2) {
      throw new Error('The stereo stream authorization response was invalid.');
    }
    return parsed.data;
  }
}

function parseSummary(response: unknown, sessionId: string): string {
  const parsed = transcriptSummaryResponseSchema.safeParse(response);
  if (!parsed.success || parsed.data.sessionId !== sessionId) {
    throw new Error('The transcript summary response was invalid.');
  }
  return parsed.data.summary;
}
