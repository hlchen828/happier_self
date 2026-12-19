import { describe, expect, it } from 'vitest';
import * as settings from './supervisionSettings.js';

const rule = { id: 'first', version: 1, enabled: true, title: 'UI', condition: 'Component choice', guidance: 'Reuse components', exception: '', scope: 'project' as const, target: '/work', history: [], expiresAt: null };
const existing = { enabled: true, machineId: 'A', agentId: 'claude', profileId: null, modelId: null, rules: 'Keep tests' };

describe('supervision experience settings', () => {
    it('preserves existing text and validates new rules, modes, and history without permitting grants', () => {
        expect(settings.SupervisionSettingsV1Schema.parse(existing)).toEqual(existing);
        const updated = { ...existing, mode: 'rules', experience: [rule], autoDecisionLimit: 2 };
        expect(settings.SupervisionSettingsV1Schema.safeParse({ ...updated, autoDecisionLimit: 0 }).success).toBe(false);
        expect(settings.SupervisionSettingsV1Schema.safeParse(updated)).toMatchObject({ success: true, data: updated });
        for (const experience of [[rule, rule], [{ ...rule, target: '' }], [{ ...rule, canApprove: true }], [{ ...rule, history: [rule] }]]) {
            expect(settings.SupervisionSettingsV1Schema.safeParse({ ...updated, experience }).success).toBe(false);
        }
    });
    it('flags contrary active guidance only for the same condition and scope', () => {
        const other = { ...rule, id: 'second', guidance: 'Build', condition: ' component  choice ' };
        expect(settings.findSupervisionConflicts([rule, other, { ...other, id: 'alt', target: '/b' }], 100)).toEqual(['first', 'second']);
        expect(settings.findSupervisionConflicts([rule, { ...other, expiresAt: 100 }], 100)).toEqual([]);
    });
    it('preserves known runtime failures and reads legacy and future failures without exposing unknown reasons', () => {
        const state = { state: 'failed', sessionId: null, runtimeId: null };
        const schema = settings.SupervisionRuntimeStateV1Schema;
        expect(schema.parse(state)).toStrictEqual(state);
        for (const failureReason of [
            'authentication_failed', 'profile_unavailable', 'model_unavailable', 'rate_limit',
            'billing_error', 'connection_failed', 'provider_error', 'startup_failed', 'relay_unavailable',
        ]) {
            expect(schema.parse({ ...state, failureReason }).failureReason).toBe(failureReason);
        }
        const future = schema.parse({ ...state, failureReason: 'future_failure' });
        expect(future.failureReason).toBeUndefined();
        expect(future).toMatchObject(state);
        expect(schema.safeParse({ ...state, errorMessage: 'private' }).success).toBe(false);
    });
    it('accepts a negotiated cancellable inspection ID without requiring it from older runtimes', () => {
        const state = { state: 'running', sessionId: 's', runtimeId: 'run' };
        const inspectionRequestId = '1813ecd3-9789-4b15-845b-7277765432da';
        const schema = settings.SupervisionRuntimeStateV1Schema;
        expect(schema.parse(state)).toStrictEqual(state);
        expect(schema.parse({ ...state, inspectionRequestId }).inspectionRequestId).toBe(inspectionRequestId);
        expect(schema.safeParse({ ...state, inspectionRequestId: 'not-a-uuid' }).success).toBe(false);
    });
    it('supports a private rules proposal and its opaque public invalidation signal', () => {
        const state = { state: 'running', sessionId: 's', runtimeId: 'run', decisionRevision: 'rev', nextDecisionCursor: 1, experienceProposal: { rule, baseVersion: null }, decisions: [] };
        expect(settings.SupervisionRuntimeStateV1Schema.safeParse(state)).toMatchObject({ success: true, data: state });
    });
});
