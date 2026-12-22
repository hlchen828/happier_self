import { redactBugReportSensitiveText } from '@happier-dev/protocol';

// Only questions and checklist operations have reviewable payloads in supervision chat.
// Without the host-reviewed occurrence, the decision bridge cannot answer a human-only request.
const reviewableTools = new Set(['AskUserQuestion', 'TodoWrite', 'TaskGet', 'TaskList', 'TaskUpdate']);
export function reviewableRequests(requests: Record<string, unknown> | null): Record<string, unknown> {
    const visible: Record<string, unknown> = Object.create(null);
    for (const [id, value] of Object.entries(requests ?? {})) {
        visible[id] = { requiresHuman: true };
        if (!value || typeof value !== 'object' || !('tool' in value) || typeof value.tool !== 'string'
            || !reviewableTools.has(value.tool) || !('occurrenceId' in value) || typeof value.occurrenceId !== 'string'
            || !('arguments' in value) || !value.arguments || typeof value.arguments !== 'object') continue;
        const payload = JSON.stringify(value.arguments);
        if (redactBugReportSensitiveText(payload) !== payload) continue;
        visible[id] = { tool: value.tool, occurrenceId: value.occurrenceId, arguments: value.arguments };
    }
    return visible;
}

/** Coalesce concurrent shutdown and provider cleanup. */
export function createRuntimeRelease(release: () => Promise<void>): () => Promise<void> {
    let pending: Promise<void> | undefined;
    return () => pending ??= release().catch(error => {
        pending = undefined;
        throw error;
    });
}

export async function readGrantedTarget<T>(check: () => Promise<void>, read: () => Promise<T>): Promise<T> {
    await check();
    const result = await read();
    await check();
    return result;
}
