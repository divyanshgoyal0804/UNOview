import {
  OnvifAuthError,
  OnvifError,
  OnvifParseError,
  OnvifResponseError,
  OnvifSoapFaultError,
  OnvifTimeoutError,
  OnvifTransportError,
} from 'onvif';
import { DeviceError } from '../../types.js';

const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EADDRNOTAVAIL', 'ENOTFOUND', 'EPIPE']);

/**
 * Normalize any failure from the onvif library (or node) to a DeviceError.
 * Messages never include credentials: the library does not put them in errors,
 * and we only forward fault reasons/subcodes.
 */
export function toDeviceError(err: unknown, operation: string): DeviceError {
  if (err instanceof DeviceError) return err;
  if (err instanceof OnvifSoapFaultError) {
    const subcodes = [err.faultSubcode, ...(err.faultSubcodes ?? [])].filter(Boolean).map(String);
    const joined = subcodes.join(' ');
    if (/NotAuthorized|FailedAuthentication|InvalidSecurity/i.test(joined) || /not authori[sz]ed/i.test(err.message)) {
      return new DeviceError('AUTH_FAILED', `${operation}: device rejected credentials (${joined || 'NotAuthorized'}). Check username/password and device clock.`, { subcodes });
    }
    if (/ActionNotSupported|NotSupported|OperationProhibited|NoSuchService/i.test(joined)) {
      return new DeviceError('NOT_SUPPORTED', `${operation}: not supported by device (${joined})`, { subcodes });
    }
    return new DeviceError('DEVICE_FAULT', `${operation}: device fault ${joined || ''} ${err.message}`.trim(), { subcodes });
  }
  if (err instanceof OnvifAuthError) return new DeviceError('AUTH_FAILED', `${operation}: ${err.message}`);
  if (err instanceof OnvifTimeoutError) return new DeviceError('TIMEOUT', `${operation}: device did not respond in time`);
  if (err instanceof OnvifTransportError) {
    return new DeviceError('UNREACHABLE', `${operation}: ${err.code ?? 'transport error'}`, { code: err.code });
  }
  if (err instanceof OnvifParseError) return new DeviceError('BAD_RESPONSE', `${operation}: unparseable device response`);
  if (err instanceof OnvifResponseError) {
    const status = (err as OnvifError & { statusCode?: number }).statusCode;
    if (status === 401 || status === 403) return new DeviceError('AUTH_FAILED', `${operation}: HTTP ${status}`);
    return new DeviceError('BAD_RESPONSE', `${operation}: ${err.message}`, { statusCode: status });
  }
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code && UNREACHABLE_CODES.has(code)) return new DeviceError('UNREACHABLE', `${operation}: ${code}`, { code });
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return new DeviceError('TIMEOUT', `${operation}: timed out`);
  if (err instanceof OnvifError) {
    const status = (err as OnvifError & { statusCode?: number }).statusCode;
    if (status === 401) return new DeviceError('AUTH_FAILED', `${operation}: HTTP 401`);
    return new DeviceError('DEVICE_FAULT', `${operation}: ${err.message}`);
  }
  return new DeviceError('DEVICE_FAULT', `${operation}: ${(err as Error)?.message ?? String(err)}`);
}
