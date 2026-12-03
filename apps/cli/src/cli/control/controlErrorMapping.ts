import { SessionControlErrorCodeSchema } from '@happier-dev/protocol';
import { HappierUpdatesDisabledError } from '@happier-dev/cli-common/firstPartyRuntime';

export type ControlCliMappedError = Readonly<{ code: string; unexpected: boolean; message?: string }>;

export function mapUnknownErrorToControlError(error: unknown): ControlCliMappedError {
  if (error instanceof HappierUpdatesDisabledError) {
    return { code: 'unsupported', unexpected: false, message: error.message };
  }
  const rawCode = error !== null && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code : null;

  const known = SessionControlErrorCodeSchema.safeParse(rawCode);

  if (known.success) {
    return { code: known.data, unexpected: false, ...(error instanceof Error && error.message ? { message: error.message } : {}) };
  }

  // Common network failures from axios/node.
  if (rawCode === 'ECONNREFUSED' || rawCode === 'ECONNRESET' || rawCode === 'ENOTFOUND' || rawCode === 'EAI_AGAIN') {
    return { code: 'server_unreachable', unexpected: false, ...(error instanceof Error && error.message ? { message: error.message } : {}) };
  }

  const message = error instanceof Error ? error.message : String(error ?? '');
  const lower = message.toLowerCase();

  if (
    lower.startsWith('usage:') ||
    lower.startsWith('missing ') ||
    lower.startsWith('invalid ') ||
    lower.includes('missing required') ||
    lower.includes('non-interactive mode') ||
    lower.includes('unknown ')
  ) {
    return { code: 'invalid_arguments', unexpected: false, ...(message ? { message } : {}) };
  }
  if (lower.includes('unauthorized') || lower.includes('forbidden')) {
    return { code: 'not_authenticated', unexpected: false, ...(message ? { message } : {}) };
  }
  if (lower.includes('timeout')) {
    return { code: 'timeout', unexpected: false, ...(message ? { message } : {}) };
  }

  return { code: 'unknown_error', unexpected: true, ...(message ? { message } : {}) };
}
