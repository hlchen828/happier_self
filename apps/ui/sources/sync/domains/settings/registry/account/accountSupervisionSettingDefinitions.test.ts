import { describe, expect, it } from 'vitest';
import { settingsParse } from '@/sync/domains/settings/settings';

const preference = { enabled: true, machineId: 'machine-B', agentId: 'claude', profileId: 'profile', modelId: 'model', rules: 'Follow only the approved plan.' };
describe('account supervision settings', () => {
    it('defaults to stopped, preserves long rules and configuration, and cannot encode a target grant or disable human review', () => {
        expect(settingsParse({}).supervisionSettingsV1).toEqual({ enabled: false, machineId: null, agentId: 'claude', profileId: null, modelId: null, rules: '' });
        expect(settingsParse({ supervisionSettingsV1: preference }).supervisionSettingsV1).toEqual(preference);
        expect(settingsParse({ supervisionSettingsV1: { ...preference, highImpactAutoApprove: true } }).supervisionSettingsV1.enabled).toBe(false);
    });
});
