import { createHash, randomUUID } from 'node:crypto';
import {
    findSupervisionConflicts, redactBugReportSensitiveText, type SupervisionDecisionV1,
    type SupervisionExperienceRuleV1, type SupervisionSettingsV1,
} from '@happier-dev/protocol';

export const SUPERVISION_DECISION_ACTIONS = ['session.message.send', 'session.permission.respond', 'session.user_action.answer'] as const;

export type SupervisionTarget = Pick<SupervisionDecisionV1, 'sessionId' | 'machineId' | 'project'>;
type DecisionInput = Readonly<{
    actionId: string;
    input: Record<string, unknown>;
    summary?: string;
    reason?: string;
    ruleIds?: string[];
    // Resolved from the reviewed target request by the host.
    occurrenceId?: string;
}>;
type ActionResult = { ok: boolean; result?: unknown };
const priority = { session: 0, project: 1, machine: 2, global: 3 } as const;

function applies(rule: SupervisionExperienceRuleV1, target: SupervisionTarget, now: number): boolean {
    if (!rule.enabled || (rule.expiresAt !== null && rule.expiresAt <= now)) return false;
    switch (rule.scope) {
        case 'global': return true;
        case 'machine': return target.machineId === rule.target;
        case 'project': return target.project === rule.target;
        case 'session': return target.sessionId === rule.target;
    }
}

function classify(response: ActionResult): SupervisionDecisionV1['outcome'] {
    if (!response.ok) return 'failed';
    const value = response.result;
    if (value && typeof value === 'object') {
        if ('ok' in value && value.ok === false) return 'failed';
        if ('kind' in value && value.kind === 'approval_request_created') return 'suggested';
    }
    return 'executed';
}

// Reject the step that would complete a second consecutive copy of any sequence.
// A single repeated instruction with intervening different work is still allowed.
function completesMessageLoop(messages: readonly string[], next: string): boolean {
    const end = messages.length;
    for (let period = 1; period * 2 <= end + 1; period++) {
        if (messages[end - period] !== next) continue;
        let offset = 1;
        while (offset < period && messages[end - offset] === messages[end - period - offset]) offset++;
        if (offset === period) return true;
    }
    return false;
}

/** Policy only narrows the existing action bridge. A cited preference never constitutes a grant. */
export class SupervisionExperience {
    private settings: SupervisionSettingsV1;
    private records: SupervisionDecisionV1[];
    private readonly inFlight = new Set<string>();
    private readonly attempts = new Map<string, { messages: string[]; requests: Set<string> }>();

    constructor(settings: SupervisionSettingsV1, history: SupervisionDecisionV1[] = []) {
        this.settings = settings;
        this.records = history;
    }

    get decisions(): readonly SupervisionDecisionV1[] { return this.records; }
    get mode() { return this.settings.mode ?? 'suggest'; }

    update(settings: SupervisionSettingsV1): void { this.settings = settings; }

    guidance(target: SupervisionTarget) {
        const now = Date.now();
        const active = (this.settings.experience ?? []).filter(rule => applies(rule, target, now))
            .sort((a, b) => priority[a.scope] - priority[b.scope]);
        return {
            mode: this.mode,
            conflicts: findSupervisionConflicts(active, now),
            rules: active.map(({ id, version, scope, title, condition, guidance, exception }) =>
                ({ id, version, scope, title, condition, guidance, exception })),
        };
    }

    // Manual reviews are not actions: never visit dispatch, consume an attempt or seed executed cases.
    recordInspection(rows: readonly (SupervisionTarget & {
        id: string; summary: string; reason: string; outcome: 'suggested' | 'failed';
    })[]): void {
        const at = Date.now();
        this.records = [...rows.map(row => ({ ...row, at, action: 'workbench.inspect', ruleIds: [],
            summary: redactBugReportSensitiveText(row.summary), reason: redactBugReportSensitiveText(row.reason),
        })), ...this.records];
    }

    async decide(target: SupervisionTarget, args: DecisionInput, dispatch: () => Promise<ActionResult>) {
        const { mode, rules, conflicts } = this.guidance(target);
        const ids = Array.from(new Set(args.ruleIds ?? []));
        const matched = ids.filter(id => rules.some(rule => rule.id === id));
        const summary = redactBugReportSensitiveText(args.summary?.trim() || args.actionId);
        const reason = redactBugReportSensitiveText(args.reason?.trim() ?? '');
        const record = (outcome: SupervisionDecisionV1['outcome'], explanation: string) => {
            this.records = [{ ...target, id: randomUUID(), at: Date.now(), action: args.actionId,
                summary, reason: explanation, ruleIds: matched, outcome }, ...this.records];
        };
        const stop = (code: string, suggestion = false) => {
            record(suggestion ? 'suggested' : 'blocked', suggestion ? reason : code);
            return { ok: false, errorCode: code, requiresHumanConfirmation: true };
        };
        if (!SUPERVISION_DECISION_ACTIONS.some(id => id === args.actionId)) return stop('unsupported_action');
        if (target.sessionId !== args.input.sessionId || 'updatedPermissions' in args.input) return stop('invalid_target_or_override');
        if (mode === 'observe') return stop('observation_only');
        if (!reason || !args.summary?.trim()) return stop('explanation_required');
        if (ids.length !== matched.length) return stop('invalid_rule_reference');
        if (conflicts.length) return stop('conflicting_rules');
        if (mode === 'suggest' || (mode === 'rules' && !matched.length)) return stop('suggestion_only', true);
        if (args.actionId !== 'session.message.send' && !(typeof args.input.requestId === 'string' && args.input.requestId.trim())) {
            return stop('explicit_request_required');
        }
        if (this.inFlight.has(target.sessionId)) return stop('target_busy');
        const attempts = this.attempts.get(target.sessionId) ?? { messages: [] as string[], requests: new Set<string>() };
        const count = attempts.messages.length + attempts.requests.size;
        if (this.settings.autoDecisionLimit !== undefined && count >= this.settings.autoDecisionLimit) return stop('decision_limit', true);
        // Keep only digests, including failed and uncertain writes. An intervening
        // approval must not restart an automated conversation loop.
        if (args.actionId === 'session.message.send') {
            if (typeof args.input.message !== 'string' || !args.input.message.trim()) return stop('invalid_message');
            const digest = createHash('sha256').update(args.input.message.trim()).digest('hex');
            if (completesMessageLoop(attempts.messages, digest)) return stop('repeated_action');
            attempts.messages.push(digest);
        } else {
            if (!args.occurrenceId) return stop('explicit_request_required');
            const digest = createHash('sha256').update(JSON.stringify([args.input.requestId, args.occurrenceId])).digest('hex');
            if (attempts.requests.has(digest)) return stop('repeated_action');
            attempts.requests.add(digest);
        }
        this.attempts.set(target.sessionId, attempts);
        this.inFlight.add(target.sessionId);
        try {
            const response = await dispatch();
            record(classify(response), reason);
            return response;
        } catch (error) {
            record('failed', reason);
            throw error;
        } finally {
            this.inFlight.delete(target.sessionId);
        }
    }
}
