import { z } from 'zod';
import { lazySchema } from '../../lazySchema.js';

const ruleFields = () => ({
    id: z.string().trim().min(1),
    title: z.string().trim().min(1),
    condition: z.string().trim().min(1),
    guidance: z.string().trim().min(1),
    exception: z.string(),
    scope: z.enum(['global', 'machine', 'project', 'session']),
    target: z.string().trim(),
    enabled: z.boolean(),
    expiresAt: z.number().int().nonnegative().nullable(),
    version: z.number().int().positive(),
});

function validScope(rule: { scope: string; target: string }): boolean {
    return rule.scope === 'global' ? !rule.target : !!rule.target;
}

export const SupervisionExperienceRuleV1Schema = lazySchema(() => z.object({
    ...ruleFields(),
    history: z.array(z.object(ruleFields()).strict().refine(validScope)),
}).strict().refine(validScope).refine(rule => rule.history.every(previous => previous.id === rule.id && previous.version < rule.version)));
export type SupervisionExperienceRuleV1 = z.infer<typeof SupervisionExperienceRuleV1Schema>;

/** Only compare equally scoped guidance. A narrower scope can deliberately override a preference. */
export function findSupervisionConflicts(rules: readonly SupervisionExperienceRuleV1[], now: number): string[] {
    const groups = new Map<string, { ids: string[]; instructions: Set<string> }>();
    for (const rule of rules) {
        if (!rule.enabled || (rule.expiresAt !== null && rule.expiresAt <= now)) continue;
        const key = JSON.stringify([rule.scope, rule.target, rule.condition.trim().replace(/\s+/g, ' ').toLowerCase()]);
        const group = groups.get(key) ?? { ids: [], instructions: new Set<string>() };
        group.ids.push(rule.id);
        group.instructions.add(JSON.stringify([rule.guidance, rule.exception]));
        groups.set(key, group);
    }
    return Array.from(groups.values()).flatMap(group => group.instructions.size > 1 ? group.ids : []);
}

export const SupervisionDecisionV1Schema = lazySchema(() => z.object({
    id: z.string().min(1), sessionId: z.string().min(1), machineId: z.string().nullable(), project: z.string().nullable(),
    at: z.number().int().nonnegative(), action: z.string().min(1), summary: z.string(), reason: z.string(),
    ruleIds: z.array(z.string()), outcome: z.enum(['suggested', 'executed', 'failed', 'blocked']),
}).strict());
export type SupervisionDecisionV1 = z.infer<typeof SupervisionDecisionV1Schema>;

/** Runtime preferences only. None of these fields authorizes a target operation. */
export const SupervisionSettingsV1Schema = lazySchema(() => z.object({
    enabled: z.boolean(),
    machineId: z.string().min(1).nullable(),
    agentId: z.string().min(1),
    profileId: z.string().min(1).nullable(),
    modelId: z.string().min(1).nullable(),
    rules: z.string(),
    autoDecisionLimit: z.number().int().positive().optional(),
    mode: z.enum(['observe', 'suggest', 'rules', 'autonomous']).optional(),
    experience: z.array(SupervisionExperienceRuleV1Schema).refine(items => new Set(items.map(item => item.id)).size === items.length).optional(),
}).strict());
export type SupervisionSettingsV1 = z.infer<typeof SupervisionSettingsV1Schema>;
export const DEFAULT_SUPERVISION_SETTINGS_V1: SupervisionSettingsV1 = Object.freeze({
    enabled: false, machineId: null, agentId: 'claude', profileId: null, modelId: null, rules: '',
});

export const SupervisionRuntimeStateV1Schema = lazySchema(() => z.object({
    state: z.enum(['stopped', 'starting', 'stopping', 'running', 'unsupported', 'failed']),
    sessionId: z.string().nullable(),
    runtimeId: z.string().nullable(),
    failureReason: z.enum([
        'authentication_failed', 'profile_unavailable', 'model_unavailable', 'rate_limit',
        'billing_error', 'connection_failed', 'provider_error', 'startup_failed', 'relay_unavailable',
    ]).optional().catch(undefined),
    decisionRevision: z.string().optional(),
    // Private first-page detail only; never include in shared machine presence.
    inspectionRequestId: z.string().uuid().optional(),
    nextDecisionCursor: z.number().int().positive().optional(),
    decisions: z.array(SupervisionDecisionV1Schema).optional(),
    experienceProposal: z.object({ rule: SupervisionExperienceRuleV1Schema, baseVersion: z.number().int().positive().nullable() }).strict().nullable().optional(),
    rulesProposal: z.object({ baseRules: z.string(), rules: z.string() }).strict().nullable().optional(),
}).strict());
export type SupervisionRuntimeStateV1 = z.infer<typeof SupervisionRuntimeStateV1Schema>;
