/**
 * Minimal API Gateway HTTP API (payload format 2.0) shapes the handler reads.
 * Hand-written on purpose so the workspace needs no `@types/aws-lambda`
 * dependency. Every field is optional/unknown because it is untrusted until
 * validated.
 */
export interface ApiGatewayEvent {
  /** The matched API Gateway route, for example `"GET /v1/sessions"`. */
  readonly routeKey?: string;
  readonly requestContext?: {
    readonly authorizer?: {
      readonly jwt?: {
        readonly claims?: unknown;
      };
    };
  };
  /** API Gateway HTTP API lowercases header names; read them with `readHeader`. */
  readonly headers?: Readonly<Record<string, string | undefined>> | null;
  readonly pathParameters?: Readonly<Record<string, string | undefined>> | null;
  readonly queryStringParameters?: Readonly<Record<string, string | undefined>> | null;
  readonly body?: string | null;
  readonly isBase64Encoded?: boolean;
}

export interface ApiGatewayResult {
  readonly statusCode: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}
