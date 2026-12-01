import { validateStreamUrlConfig, type StreamUrlConfig } from './config.js';

type Environment = Readonly<Record<string, string | undefined>>;

/** Validated configuration for the production API Lambda. */
export interface AppConfig {
  readonly streamUrl: StreamUrlConfig;
}

function required(env: Environment, name: string): string {
  const value = env[name];
  if (!value || value.trim() !== value) {
    throw new Error(`Invalid API configuration: ${name}.`);
  }
  return value;
}

/**
 * Read and validate the environment once, at cold start. A bad value fails the
 * Lambda loudly before any request is served. Messages name the variable but
 * never echo its value.
 *
 * - `AWS_REGION` (set by Lambda): Transcribe Region.
 * - `ALLOWED_LANGUAGE_CODES`: comma-separated, for example `en-US,es-US`.
 * - `STREAM_URL_EXPIRY_SECONDS` (optional): defaults to the proposed 60.
 *
 * Storage settings (table names) belong to the repository adapter, which reads
 * its own variables; see `createRepository` in `app-lambda.ts`.
 */
export function loadAppConfig(env: Environment): AppConfig {
  const region = required(env, 'AWS_REGION');
  const languages = required(env, 'ALLOWED_LANGUAGE_CODES')
    .split(',')
    .map((code) => code.trim());
  if (languages.some((code) => code === '')) {
    throw new Error('Invalid API configuration: ALLOWED_LANGUAGE_CODES.');
  }

  const rawExpiry = env['STREAM_URL_EXPIRY_SECONDS'];
  let expirySeconds: number | undefined;
  if (rawExpiry !== undefined) {
    if (!/^\d{1,4}$/.test(rawExpiry)) {
      throw new Error('Invalid API configuration: STREAM_URL_EXPIRY_SECONDS.');
    }
    expirySeconds = Number(rawExpiry);
  }

  try {
    return {
      streamUrl: validateStreamUrlConfig({
        region,
        allowedLanguageCodes: languages,
        ...(expirySeconds === undefined ? {} : { expirySeconds }),
      }),
    };
  } catch {
    // validateStreamUrlConfig already avoids echoing values; restate in env terms.
    throw new Error('Invalid API configuration: stream URL settings.');
  }
}
