import type { SupervisionRuntimeStateV1 } from '@happier-dev/protocol';

function record(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Classify only terminal SDK error envelopes. Never forward provider diagnostics or message text. */
export function supervisionProviderFailure(value: unknown): SupervisionRuntimeStateV1['failureReason'] {
    const event = record(value);
    if (!event) return;
    if (event.type === 'assistant') {
        if (!event.error && event.is_api_error_message !== true) return;
    } else if (event.type !== 'result' || !(event.is_error === true || String(event.subtype).startsWith('error_'))) return;
    switch (event.error) {
        case 'authentication_failed': case 'billing_error': case 'rate_limit': return event.error;
        case 'model_not_found': return 'model_unavailable';
    }
    const content = record(event.message)?.content;
    const detail = [event.result, ...(Array.isArray(event.errors) ? event.errors : []),
        ...(Array.isArray(content) ? content.map(block => record(block)?.text) : [])]
        .filter(item => typeof item === 'string').join(' ');
    if (/not logged in|invalid api key|authentication_error|invalid x-api-key|API Error: 401/i.test(detail)) return 'authentication_failed';
    if (/model.{0,100}(?:not found|not available|does not exist|not have access|unsupported)|unknown model|invalid model/i.test(detail)) return 'model_unavailable';
    if (/connection error|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|request timed out/i.test(detail)) return 'connection_failed';
    if (/rate_limit_error|API Error: 429/i.test(detail)) return 'rate_limit';
    return 'provider_error';
}
