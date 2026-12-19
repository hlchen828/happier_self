import { describe, expect, it } from 'vitest';
import type { SupervisionExperienceRuleV1 } from '@happier-dev/protocol';
import { buildExperienceUpdate, parseLocalExpiry, reviewExperience } from './experienceDraft';

const rule: SupervisionExperienceRuleV1 = { id: 'rule', title: 'Reuse components', condition: 'Picking a module',
    guidance: 'Prefer reuse', exception: '', enabled: true, scope: 'project', target: '/app', expiresAt: null, version: 1, history: [] };

describe('reviewing supervision experience', () => {
    it('does not allow an agent to seed a version or history, replace an unrelated rule or overwrite concurrent edits', () => {
        const proposal = { ...rule, guidance: 'Prefer simplicity', version: 3, history: [{ ...rule, version: 2 }] };
        expect(reviewExperience({ rule: proposal, baseVersion: null }, [rule])).toBeNull();
        expect(reviewExperience({ rule: proposal, baseVersion: 2 }, [rule])).toBeNull();
        const edit = reviewExperience({ rule: proposal, baseVersion: 1 }, [rule]);
        if (!edit) throw new Error('Expected a draft');
        expect(buildExperienceUpdate([rule], edit, 'save')).toMatchObject({ rules: [{ version: 2,
            guidance: 'Prefer simplicity', history: [{ version: 1, guidance: 'Prefer reuse' }] }] });
        const concurrent = { ...rule, title: 'Renamed on mobile' };
        expect(buildExperienceUpdate([concurrent], edit, 'delete')).toEqual({ error: 'stale' });
        expect(buildExperienceUpdate([concurrent], edit, 'save')).toEqual({ error: 'stale' });
    });
    it('restores a reviewed snapshot as a new version and preserves unrelated rules', () => {
        const { history, ...previous } = rule;
        const current = { ...rule, guidance: 'New', version: 2, history: [...history, previous] };
        const unrelated = { ...rule, id: 'another', target: '/other' };
        const result = buildExperienceUpdate([current, unrelated], { original: current, draft: previous }, 'save');
        expect(result).toMatchObject({ rules: [{ ...previous, version: 3, history: [previous, { version: 2, guidance: 'New' }] }, unrelated] });
    });
    it('rejects a conflicting change but permits disabling a rule to repair the conflict', () => {
        const duplicate = { ...rule, id: 'other', guidance: 'Opposite' };
        expect(buildExperienceUpdate([rule], { original: null, draft: duplicate }, 'save')).toMatchObject({ error: 'conflict' });
        expect(buildExperienceUpdate([rule, duplicate], { original: rule, draft: { ...rule, enabled: false } }, 'save'))
            .toMatchObject({ rules: [{ enabled: false, version: 2 }, duplicate] });
    });
    it('rejects invalid date rollovers and leaves a blank expiry unset', () => {
        expect(parseLocalExpiry('')).toBeNull();
        expect(parseLocalExpiry('2027-02-29 10:00')).toBeUndefined();
        expect(parseLocalExpiry('2028-02-29 10:00')).toEqual(new Date(2028, 1, 29, 10, 0).getTime());
    });
});
