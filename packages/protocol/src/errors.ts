// Error codes travel in the response body; the HTTP status is derived from
// them so clients and proxies agree on both.
export const ERROR_STATUS = {
  bad_request: 400,
  invalid_filter: 400,
  unknown_column: 400,
  unknown_source: 404,
  too_many_groups: 400,
  not_aggregatable: 400,
  unauthenticated: 401,
  forbidden: 403,
  query_too_expensive: 413,
  rate_limited: 429,
  internal: 500,
  upstream_error: 502,
  query_timeout: 504,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export interface ErrorBody {
  error: { code: ErrorCode; message: string };
}

export class ProtocolError extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode, message: string) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }

  toBody(): ErrorBody {
    return { error: { code: this.code, message: this.message } };
  }
}
