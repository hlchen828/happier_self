import { describe, expect, it } from 'vitest';

import { AgentStateSchema } from '@/sync/domains/state/storageTypes';

describe('AgentStateSchema', () => {
    it('parses JSON strings for backward compatibility', () => {
        const parsed = AgentStateSchema.safeParse(JSON.stringify({ controlledByUser: true }));
        expect(parsed.success).toBe(true);
        if (!parsed.success) return;
        expect(parsed.data.controlledByUser).toBe(true);
    });

    it('keeps ordinary state but fails closed on malformed supervision projection', () => {
        const parsed = AgentStateSchema.parse({ controlledByUser: true, supervision: { enabled: 'true', supported: true } });
        expect(parsed.controlledByUser).toBe(true);
        expect(parsed.supervision).toBeUndefined();
        const state = { enabled: true, supported: true, supervisorSessionId: 'supervisor', supervisorRuntimeId: 'runtime', processingRequestIds: ['request'] };
        expect(AgentStateSchema.parse({ supervision: state }).supervision).toEqual(state);
    });

    it('accepts object values', () => {
        const parsed = AgentStateSchema.safeParse({ controlledByUser: true });
        expect(parsed.success).toBe(true);
        if (!parsed.success) return;
        expect(parsed.data.controlledByUser).toBe(true);
    });
});

