import type { DeviceError } from '@unoview/device-sdk';

export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new HttpError(404, 'NOT_FOUND', `${what} not found`);
export const forbidden = (msg = 'insufficient permissions') => new HttpError(403, 'FORBIDDEN', msg);
export const unauthorized = (msg = 'authentication required') => new HttpError(401, 'UNAUTHENTICATED', msg);
export const badRequest = (msg: string, details?: unknown) => new HttpError(400, 'BAD_REQUEST', msg, details);
export const conflict = (msg: string) => new HttpError(409, 'CONFLICT', msg);
export const unavailable = (msg: string) => new HttpError(503, 'UNAVAILABLE', msg);

/** Device errors → HTTP. Device-side problems are upstream failures (502/504), not client errors. */
export function deviceErrorToHttp(err: DeviceError): HttpError {
  switch (err.code) {
    case 'AUTH_FAILED':
    case 'CLOCK_SKEW':
      return new HttpError(422, err.code, err.message);
    case 'NOT_SUPPORTED':
      return new HttpError(501, err.code, err.message);
    case 'POLICY_VIOLATION':
      return new HttpError(400, err.code, err.message);
    case 'TIMEOUT':
      return new HttpError(504, err.code, err.message);
    default:
      return new HttpError(502, err.code, err.message);
  }
}
