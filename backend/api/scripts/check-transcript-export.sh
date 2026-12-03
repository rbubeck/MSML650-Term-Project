#!/usr/bin/env bash
set +x
set -euo pipefail

resume_session=''
if [[ $# -gt 0 ]]; then
  if [[ $# -ne 2 || "$1" != '--resume' ]]; then
    printf 'Usage: %s [--resume <test-session-id>]\n' "$0" >&2
    exit 2
  fi
  resume_session=$2
fi

cd "$(dirname "$0")/../../.."
local_settings=backend/api/scripts/.env.create-session-idempotency
if [[ -f "$local_settings" ]]; then
  source "$local_settings"
fi

api_base=${VITE_API_BASE_URL:-${cloudscribe_default_api_base:-}}
pool_id=${VITE_COGNITO_USER_POOL_ID:-${cloudscribe_default_pool_id:-}}
client_id=${VITE_COGNITO_CLIENT_ID:-${cloudscribe_default_client_id:-}}
if [[ -z "$api_base" ]]; then
  read -r -p 'Control API invoke URL: ' api_base
fi
if [[ -z "$pool_id" ]]; then
  read -r -p 'Cognito user pool ID: ' pool_id
fi
if [[ -z "$client_id" ]]; then
  read -r -p 'Cognito app client ID: ' client_id
fi
read -r -p 'CloudScribe test user email: ' username
read -r -s -p 'CloudScribe test user password: ' password
printf '\n' >&2

# Keep the terminal available for checking the S3 object before deleting the test session.
exec 3<&0
printf '%s\0%s' "$username" "$password" |
  node --input-type=module -e "$(cat <<'JAVASCRIPT'
import { randomUUID } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';

class CheckError extends Error {}

async function main() {
  const [baseUrl, userPoolId, userPoolClientId, resumeSession] = process.argv.slice(1);
  const [username, password] = readFileSync(0, 'utf8').split('\0');
  const sessionIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
  if (!/^https:\/\/[a-z0-9]+\.execute-api\.us-east-2\.amazonaws\.com\/?$/.test(baseUrl)) {
    throw new CheckError('Use the Ohio control API invoke URL for the $default stage.');
  }
  if (!userPoolId || !userPoolClientId || !username || !password) {
    throw new CheckError('Cognito configuration and a test user are required.');
  }
  if (resumeSession && !sessionIdPattern.test(resumeSession)) {
    throw new CheckError('Use the test session ID printed by the previous run.');
  }

  const { Amplify } = await import('aws-amplify');
  const { signIn, fetchAuthSession } = await import('aws-amplify/auth');
  Amplify.configure({ Auth: { Cognito: { userPoolId, userPoolClientId } } });
  const login = await signIn({ username, password });
  if (!login.isSignedIn) throw new CheckError('The test user needs another Cognito sign-in step.');
  const token = (await fetchAuthSession()).tokens?.accessToken?.toString();
  if (!token) throw new CheckError('Cognito returned no access token.');

  async function request(label, expected, method, path, body, key) {
    const response = await fetch(new URL(path, baseUrl), {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(35_000),
    });
    console.log(`${label}: HTTP ${response.status}`);
    if (response.status !== expected) {
      const body = await response.json().catch(() => null);
      const messages = [
        'Transcript export is unavailable.',
        'Could not save the transcript. Retry Finish.',
        'An internal error occurred.',
      ];
      const message = body?.message === 'Internal Server Error'
        ? ' API Gateway returned a generic integration error.'
        : messages.includes(body?.error?.message) ? ` Lambda returned: ${body.error.message}` : '';
      throw new CheckError(`Expected HTTP ${expected} for ${label}.${message}`);
    }
    if (response.ok && response.status !== 204) return response.json();
  }

  let id = resumeSession;
  if (!id) {
    const key = randomUUID();
    const created = await request('Create test session', 201, 'POST', '/v1/sessions', {
      languageCode: 'en-US',
      title: `Transcript export check ${key.slice(0, 8)}`,
    }, key);
    id = created?.sessionId;
    if (typeof id !== 'string' || !sessionIdPattern.test(id)) {
      throw new CheckError('Create did not return an expected session ID.');
    }
  }
  console.log(`Test transcript object: transcripts/${id}.txt`);
  const session = `/v1/sessions/${id}`;
  const text = 'Synthetic CloudScribe export check.';

  if (!resumeSession) {
    const signed = await request('Issue stream epoch', 200, 'POST', `${session}/stream-url`, {});
    const streamEpoch = signed?.streamEpoch;
    if (!Number.isSafeInteger(streamEpoch) || streamEpoch < 1) {
      throw new CheckError('Stream authorization did not return a valid epoch.');
    }
    const saved = await request('Save synthetic final', 200, 'POST', `${session}/segments`, {
      segments: [{ streamEpoch, resultId: 'export-check', startMs: 0, endMs: 1000, text }],
    }, randomUUID());
    if (saved?.results?.[0]?.status !== 'SAVED') {
      throw new CheckError('The synthetic final was not saved.');
    }
  }
  const finished = await request('Finish and export', 200, 'POST', `${session}/complete`, {});
  if (resumeSession && !/^Transcript export check [a-f0-9]{8}$/.test(finished?.title ?? '')) {
    throw new CheckError('This session does not have the smoke test title. Stopped before deleting it.');
  }
  const retried = await request('Retry Finish', 200, 'POST', `${session}/complete`, {});
  if (finished?.state !== 'COMPLETED' || finished.sessionId !== id || !finished.completedAt ||
      retried?.state !== 'COMPLETED' || retried.sessionId !== id ||
      retried.completedAt !== finished.completedAt) {
    throw new CheckError('Finish and its retry did not return the same completed session.');
  }

  const terminal = createInterface({
    input: createReadStream('', { fd: 3 }),
    output: process.stderr,
  });
  try {
    await terminal.question(`Verify the S3 file contains this line: ${text}\nPress Enter to delete the test session. `);
  } finally {
    terminal.close();
  }
  await request('Delete test session', 204, 'DELETE', session);
  await request('Retry Delete', 404, 'DELETE', session);
  console.log('PASS: API checks. Refresh S3 and verify the test object is gone.');
}

try {
  await main();
} catch (error) {
  const message = error instanceof CheckError ? error.message
    : error?.code === 'ERR_MODULE_NOT_FOUND' ? 'Install the repository dependencies with npm ci.'
    : 'The check stopped. Verify the test user, deployed routes, and Lambda logs.';
  console.error(message);
  process.exitCode = 1;
}
JAVASCRIPT
)" "$api_base" "$pool_id" "$client_id" "$resume_session"
