import { decisionReason, decisionTitle } from '@/utils/sessions/supervisionDecisionTitle';
import * as React from 'react';
import {
    findSupervisionConflicts,
    type SupervisionDecisionV1 as Decision,
    type SupervisionExperienceRuleV1 as Rule,
    type SupervisionRuntimeStateV1,
    type SupervisionSettingsV1,
} from '@happier-dev/protocol';
import { DropdownMenu } from '@/components/ui/forms/dropdown/DropdownMenu';
import { Item } from '@/components/ui/lists/Item';
import { ItemGroup } from '@/components/ui/lists/ItemGroup';
import { Modal } from '@/modal';
import { randomUUID } from '@/platform/randomUUID';
import { storage, useSetting } from '@/sync/domains/state/storage';
import { t } from '@/text';
import { ExperienceChoices } from './ExperienceChoices';
import { ExperienceEditor, ExperienceField, scopeLabel } from './ExperienceEditor';
import { buildExperienceUpdate, formatLocalExpiry, reviewExperience, type ExperienceEdit, type ExperienceSnapshot } from './experienceDraft';

const NO_RULES: readonly Rule[] = Object.freeze([]);
const NO_DECISIONS: readonly Decision[] = Object.freeze([]);
type Mode = NonNullable<SupervisionSettingsV1['mode']>;

function modeOptions() {
    return [
        { id: 'observe', title: t('supervision.observe') },
        { id: 'suggest', title: t('supervision.suggest') },
        { id: 'rules', title: t('supervision.matchRules') },
        { id: 'autonomous', title: t('supervision.autonomous') },
    ] as const satisfies readonly { id: Mode; title: string }[];
}

type SaveSettings = (settings: SupervisionSettingsV1) => Promise<boolean>;

function DecisionLimit(props: Readonly<{ save: SaveSettings; isCurrent: () => boolean }>) {
    const settings = useSetting('supervisionSettingsV1');
    const [input, setInput] = React.useState<string | null>(null);
    const baseline = React.useRef(settings.autoDecisionLimit);
    const title = t('supervision.autoDecisionLimit');
    if (input === null) {
        return <Item testID="experience-limit" title={title} detail={String(settings.autoDecisionLimit ?? t('common.none'))}
            subtitle={t('supervision.limitHelp')} subtitleLines={0} onPress={() => {
                baseline.current = settings.autoDecisionLimit;
                setInput(String(settings.autoDecisionLimit ?? ''));
            }} />;
    }
    const value = input.trim();
    const limit = value === '' ? undefined : Number(value);
    const valid = limit === undefined || (/^\d+$/.test(value) && Number.isSafeInteger(limit) && limit > 0);
    const save = async () => {
        if (!valid || !await Modal.confirm(`${title}: ${limit ?? t('common.none')}`, t('supervision.limitHelp'))) return;
        if (!props.isCurrent()) return;
        const { autoDecisionLimit, ...current } = storage.getState().settings.supervisionSettingsV1;
        if (autoDecisionLimit !== baseline.current) { Modal.alert(t('common.error'), t('supervision.staleRule')); return; }
        if (!await props.save(limit === undefined ? current : { ...current, autoDecisionLimit: limit })) return;
        setInput(null);
    };
    return <>
        <ExperienceField name="limit-input" label={title} value={input} change={setInput} numeric />
        <Item testID="experience-limit-save" title={t('common.save')} subtitle={t('supervision.limitHelp')} subtitleLines={0}
            disabled={!valid || limit === baseline.current} onPress={() => { void save(); }} showChevron={false} />
        <Item title={t('common.cancel')} onPress={() => setInput(null)} showChevron={false} />
    </>;
}

function ruleDetails(rule: ExperienceSnapshot) {
    return [
        `${scopeLabel(rule.scope)} ${rule.target}`,
        `${t('supervision.condition')}: ${rule.condition}`,
        `${t('supervision.guidance')}: ${rule.guidance}`,
        rule.exception && `${t('supervision.exception')}: ${rule.exception}`,
        rule.enabled ? t('common.enabled') : t('common.disabled'),
        formatLocalExpiry(rule.expiresAt),
    ].filter(Boolean).join('\n');
}

function createRule(decision?: Decision): ExperienceEdit {
    // A correction starts with empty guidance rather than copying an untrusted action or replaying it.
    return { original: null, draft: { id: randomUUID(), title: '', condition: decision?.summary ?? '',
        guidance: '', exception: '', scope: decision ? 'session' : 'global', target: decision?.sessionId ?? '',
        enabled: true, expiresAt: null, version: 1 } };
}

function DecisionLog(props: Readonly<{
    decisions: readonly Decision[];
    rules: readonly Rule[];
    correct: (edit: ExperienceEdit) => void;
    openSession: (sessionId: string) => void;
}>) {
    const [open, setOpen] = React.useState(false);
    const [selected, setSelected] = React.useState<string | null>(null);
    const { decisions, rules } = props;
    const decision = decisions.find(entry => entry.id === selected) ?? decisions.reduce<Decision | null>(
        (latest, entry) => latest && entry.at <= latest.at ? latest : entry, null);
    const matches = decision?.ruleIds.map(id => rules.find(rule => rule.id === id)?.title ?? id) ?? [];
    return <ItemGroup title={t('supervision.decisions')}>
        {decision ? <>
            <Item title={decisionTitle(decision)} subtitle={[decision.machineId, decision.project, decision.sessionId,
                decision.action, decision.summary, decisionReason(decision), `${t('supervision.matches')}: ${matches.join(', ') || t('common.none')}`]
                .filter(Boolean).join('\n')} subtitleLines={0} showChevron={false} />
            <Item testID="experience-source" title={t('runs.openSession')} onPress={() => props.openSession(decision.sessionId)} />
            <Item testID="experience-correct" title={t('supervision.correct')} onPress={() => props.correct(createRule(decision))} />
            {decisions.length > 1 ? <Item testID="experience-decisions" title={open ? t('common.close') : t('common.history')}
                detail={String(decisions.length)} onPress={() => setOpen(!open)} /> : null}
            {open ? <ExperienceChoices items={decisions.map(entry => ({ id: entry.id, title: decisionTitle(entry),
                subtitle: entry.summary, keywords: [entry.action, entry.project, entry.machineId, entry.sessionId, entry.reason].join(' ') }))}
                onSelect={id => { setSelected(id); setOpen(false); }} /> : null}
        </> : <Item title={t('supervision.noDecisions')} showChevron={false} />}
    </ItemGroup>;
}

export function SupervisionExperience(props: Readonly<{
    save: SaveSettings;
    isCurrent: () => boolean;
    state: SupervisionRuntimeStateV1 | null;
    openSession: (sessionId: string) => void;
}>) {
    const settings = useSetting('supervisionSettingsV1');
    const [edit, setEdit] = React.useState<ExperienceEdit | null>(null);
    const [open, setOpen] = React.useState<'mode' | 'rules' | 'history' | null>(null);
    const [selected, setSelected] = React.useState<string | null>(null);
    const rules = settings.experience ?? NO_RULES;
    const decisions = props.state?.decisions ?? NO_DECISIONS;
    const proposal = props.state?.experienceProposal;
    const rule = rules.find(item => item.id === selected) ?? rules[0];
    const mode = settings.mode ?? 'suggest';
    const stale = () => Modal.alert(t('common.error'), t('supervision.staleRule'));
    const chooseMode = async (id: string) => {
        const next = modeOptions().find(item => item.id === id);
        if (!next || id === mode) return;
        if ((id === 'autonomous' || id === 'rules') && !await Modal.confirm(next.title, t('supervision.confirmAutomatic'))) return;
        if (!props.isCurrent()) return;
        const current = storage.getState().settings.supervisionSettingsV1;
        if ((current.mode ?? 'suggest') !== mode) return stale();
        await props.save({ ...current, mode: next.id });
    };
    const change = async (change: ExperienceEdit, action: 'save' | 'delete') => {
        const remove = action === 'delete';
        const label = remove ? t('common.delete') : t('common.save');
        if (!await Modal.confirm(`${label}: ${change.draft.title}`, ruleDetails(change.draft), { destructive: remove, confirmText: label })) return;
        if (!props.isCurrent()) return;
        const current = storage.getState().settings.supervisionSettingsV1;
        const update = buildExperienceUpdate(current.experience ?? NO_RULES, change, action);
        if (!update.rules) {
            if (update.error === 'stale') return stale();
            return Modal.alert(t('common.error'), update.error === 'conflict' ? t('supervision.ruleConflict') : t('supervision.invalidRule'));
        }
        if (!await props.save({ ...current, experience: update.rules })) return;
        setSelected(remove ? null : change.draft.id);
        setEdit(null);
        setOpen(null);
    };
    const start = (value: ExperienceEdit) => { setOpen(null); setEdit(value); };
    if (edit) return <ExperienceEditor initial={edit.draft} onSave={draft => { void change({ ...edit, draft }, 'save'); }} onCancel={() => setEdit(null)} />;
    return <>
        <ItemGroup title={t('supervision.experience')} footer={t('supervision.rulesFooter')}>
            <DropdownMenu open={open === 'mode'} onOpenChange={value => setOpen(value ? 'mode' : null)}
                items={modeOptions().map(item => ({ ...item, testID: `experience-mode-${item.id}` }))}
                selectedId={mode} itemTrigger={{ title: t('supervision.mode'), itemProps: { testID: 'experience-mode' } }}
                onSelect={id => { void chooseMode(id); }} />
            <DecisionLimit save={props.save} isCurrent={props.isCurrent} />
            <Item testID="experience-new" title={t('supervision.newRule')} onPress={() => start(createRule())} />
            {proposal ? <Item testID="experience-proposal" title={t('supervision.reviewRule')} subtitle={proposal.rule.title}
                onPress={() => {
                    const review = reviewExperience(proposal, rules);
                    if (!review) return stale();
                    start(review);
                }} /> : null}
        </ItemGroup>
        {rule ? <ItemGroup title={t('supervision.savedRules')}>
            <Item testID="experience-list" title={open === 'rules' ? t('common.close') : t('supervision.searchExperience')}
                detail={String(rules.length)} onPress={() => setOpen(open === 'rules' ? null : 'rules')} />
            {open === 'rules' ? <ExperienceChoices items={rules.map(entry => ({ id: entry.id, title: entry.title,
                subtitle: `${scopeLabel(entry.scope)} ${entry.target} · ${entry.condition}`, keywords: entry.guidance }))}
                onSelect={id => { setSelected(id); setOpen(null); }} /> : null}
            <Item testID="experience-selected" title={rule.title} subtitle={`${ruleDetails(rule)}\n${t('common.version')} ${rule.version}`}
                subtitleLines={0} showChevron={false} />
            {findSupervisionConflicts(rules, Date.now()).includes(rule.id) ? <Item title={t('supervision.ruleConflict')} destructive showChevron={false} /> : null}
            {props.state?.decisions ? <Item title={t('supervision.hitCount')} detail={String(decisions.filter(d => d.ruleIds.includes(rule.id)).length)} showChevron={false} /> : null}
            <Item testID="experience-edit" title={t('common.edit')} onPress={() => start({ original: rule, draft: rule })} />
            {rule.history.length ? <Item testID="experience-restore" title={open === 'history' ? t('common.close') : t('supervision.restore')}
                onPress={() => setOpen(open === 'history' ? null : 'history')} /> : null}
            {open === 'history' ? <ExperienceChoices items={rule.history.map(entry => ({ id: String(entry.version),
                title: `${t('common.version')} ${entry.version} · ${entry.title}`, subtitle: entry.guidance }))}
                onSelect={version => {
                    const prior = rule.history.find(entry => String(entry.version) === version);
                    if (prior) start({ original: rule, draft: prior });
                }} /> : null}
            <Item testID="experience-delete" title={t('common.delete')} destructive showChevron={false}
                onPress={() => { void change({ original: rule, draft: rule }, 'delete'); }} />
        </ItemGroup> : null}
        {props.state?.decisions ? <DecisionLog key={props.state.runtimeId} decisions={decisions} rules={rules} correct={start} openSession={props.openSession} /> : null}
    </>;
}
