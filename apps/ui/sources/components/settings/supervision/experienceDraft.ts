import {
    findSupervisionConflicts,
    SupervisionExperienceRuleV1Schema,
    type SupervisionExperienceRuleV1 as Rule,
    type SupervisionRuntimeStateV1,
} from '@happier-dev/protocol';

export type ExperienceSnapshot = Rule['history'][number];
export type ExperienceEdit = Readonly<{ original: Rule | null; draft: ExperienceSnapshot }>;

export function reviewExperience(proposal: NonNullable<SupervisionRuntimeStateV1['experienceProposal']>, rules: readonly Rule[]): ExperienceEdit | null {
    const original = rules.find(rule => rule.id === proposal.rule.id) ?? null;
    if ((original?.version ?? null) !== proposal.baseVersion) return null;
    return { original, draft: proposal.rule };
}

export function buildExperienceUpdate(rules: readonly Rule[], { original, draft }: ExperienceEdit, action: 'save' | 'delete') {
    const current = rules.find(rule => rule.id === draft.id) ?? null;
    if (JSON.stringify(current) !== JSON.stringify(original)) return { error: 'stale' } as const;
    if (action === 'delete') return { rules: rules.filter(rule => rule.id !== draft.id) };
    // Historical versions only come from the current account, never from a proposal or a restored snapshot.
    const history = current ? [...current.history] : [];
    if (current) {
        const { history: _history, ...snapshot } = current;
        history.push(snapshot);
    }
    const result = SupervisionExperienceRuleV1Schema.safeParse({ ...draft, version: (current?.version ?? 0) + 1, history });
    if (!result.success) return { error: 'invalid' } as const;
    const next = current ? rules.map(rule => rule.id === current.id ? result.data : rule) : [...rules, result.data];
    if (findSupervisionConflicts(next, Date.now()).includes(draft.id)) return { error: 'conflict' } as const;
    return { rules: next };
}

export function formatLocalExpiry(value: number | null): string {
    if (value === null) return '';
    const date = new Date(value);
    const two = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function parseLocalExpiry(text: string): number | null | undefined {
    if (!text.trim()) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(text.trim());
    if (!match) return undefined;
    const [, y, m, d, h, min] = match;
    const value = new Date(Number(y), Number(m) - 1, Number(d), Number(h), Number(min)).getTime();
    return formatLocalExpiry(value) === text.trim() && value >= 0 ? value : undefined;
}
