/** An error with an HTTP status and an OpenAI-style error type, returned to the caller as JSON. */
export class ApiError extends Error {
  constructor(public status: number, message: string, public code = 'invalid_request_error') { super(message); }
}

const fallbackCode = (status: number) =>
  status === 401 ? 'authentication_error' : status === 404 ? 'not_found' : status === 429 ? 'capacity_exhausted'
  : status === 503 ? 'service_unavailable' : status >= 500 ? 'internal_error' : 'invalid_request_error';

export function publicError(error: unknown): Response {
  const known = error instanceof ApiError, status = known ? error.status : 500;
  const message = known ? error.message : 'The request could not be completed.';
  const type = known ? error.code : 'internal_error';
  const code = known && error.code !== 'invalid_request_error' ? error.code : fallbackCode(status);
  return Response.json({ detail: message, error: { message, type, code, retryable: [429, 502, 503, 504].includes(status) } }, { status });
}
