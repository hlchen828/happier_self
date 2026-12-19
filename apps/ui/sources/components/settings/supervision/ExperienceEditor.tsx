import * as React from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { DropdownMenu } from '@/components/ui/forms/dropdown/DropdownMenu';
import { FieldItem } from '@/components/ui/forms/FieldItem';
import { Switch } from '@/components/ui/forms/Switch';
import { Item } from '@/components/ui/lists/Item';
import { ItemGroup } from '@/components/ui/lists/ItemGroup';
import { TextInput } from '@/components/ui/text/Text';
import { storage } from '@/sync/domains/state/storage';
import { t } from '@/text';
import { getSessionName } from '@/utils/sessions/sessionUtils';
import { ExperienceChoices, type ExperienceChoice } from './ExperienceChoices';
import { formatLocalExpiry, parseLocalExpiry, type ExperienceSnapshot } from './experienceDraft';

const styles = StyleSheet.create(theme => ({
    field: { paddingVertical: 8, paddingHorizontal: 16 },
    input: { backgroundColor: theme.colors.surface.base, color: theme.colors.text.primary, padding: 12, borderRadius: 8 },
}));

export function scopeLabel(scope: ExperienceSnapshot['scope']): string {
    switch (scope) {
        case 'global': return t('supervision.global');
        case 'machine': return t('supervision.machine');
        case 'project': return t('supervision.project');
        case 'session': return t('supervision.session');
    }
}

export function ExperienceField(props: Readonly<{ name: string; label: string; value: string; change: (value: string) => void; multiline?: boolean; numeric?: boolean }>) {
    return <FieldItem style={styles.field} label={props.label}>
        <TextInput accessibilityLabel={props.label} testID={`experience-${props.name}`} value={props.value}
            onChangeText={props.change} keyboardType={props.numeric ? 'number-pad' : 'default'} autoCapitalize="none" autoCorrect={false} multiline={props.multiline} style={styles.input} />
    </FieldItem>;
}

function TargetChoices(props: Readonly<{ scope: ExperienceSnapshot['scope']; select: (target: string) => void }>) {
    const machines = storage(state => props.scope === 'machine' ? state.machines : null);
    const sessions = storage(state => props.scope !== 'machine' ? state.sessions : null);
    const items = React.useMemo(() => {
        if (machines) return Object.values(machines).map(machine => ({ id: machine.id,
            title: machine.metadata?.displayName || machine.metadata?.host || machine.id, subtitle: machine.id }));
        const rows = new Map<string, ExperienceChoice>();
        for (const session of Object.values(sessions ?? {})) {
            if (session.archivedAt != null) continue;
            const id = props.scope === 'session' ? session.id : session.metadata?.path;
            if (id && !rows.has(id)) rows.set(id, { id, title: getSessionName(session), subtitle: id });
        }
        return Array.from(rows.values());
    }, [machines, sessions, props.scope]);
    return <ExperienceChoices items={items} onSelect={props.select} />;
}

export function ExperienceEditor(props: Readonly<{
    initial: ExperienceSnapshot;
    onCancel: () => void;
    onSave: (draft: ExperienceSnapshot) => void;
}>) {
    const [draft, setDraft] = React.useState(props.initial);
    const [expiry, setExpiry] = React.useState(() => formatLocalExpiry(props.initial.expiresAt));
    const expiresAt = expiry === formatLocalExpiry(props.initial.expiresAt) ? props.initial.expiresAt : parseLocalExpiry(expiry);
    const [picker, setPicker] = React.useState<'scope' | 'target' | null>(null);
    const patch = (change: Partial<ExperienceSnapshot>) => setDraft(previous => ({ ...previous, ...change }));
    const setTarget = (target: string) => { patch({ target }); setPicker(null); };
    const invalid = !draft.title.trim() || !draft.condition.trim() || !draft.guidance.trim()
        || (draft.scope !== 'global' && !draft.target.trim()) || expiresAt === undefined;
    return <ItemGroup title={t('supervision.experience')} footer={t('supervision.rulesFooter')}>
        <ExperienceField name="title" label={t('supervision.ruleName')} value={draft.title} change={title => patch({ title })} />
        <DropdownMenu open={picker === 'scope'} onOpenChange={open => setPicker(open ? 'scope' : null)}
            selectedId={draft.scope} itemTrigger={{ title: t('supervision.scope'), itemProps: { testID: 'experience-scope' } }}
            items={(['global', 'project', 'machine', 'session'] as const).map(id => ({ id, title: scopeLabel(id) }))}
            onSelect={scope => {
                if (scope !== draft.scope && (scope === 'global' || scope === 'machine' || scope === 'project' || scope === 'session')) {
                    patch({ scope, target: '' });
                }
            }} />
        {draft.scope !== 'global' ? <>
            <ExperienceField name="target" label={draft.scope === 'project' ? t('supervision.projectPath') : `${scopeLabel(draft.scope)} ID`}
                value={draft.target} change={target => patch({ target })} />
            <Item testID="experience-select-target" title={picker === 'target' ? t('common.close') : t('supervision.chooseTarget')}
                onPress={() => setPicker(picker === 'target' ? null : 'target')} />
            {picker === 'target' ? <TargetChoices scope={draft.scope} select={setTarget} /> : null}
        </> : null}
        <ExperienceField name="condition" label={t('supervision.condition')} value={draft.condition} multiline change={condition => patch({ condition })} />
        <ExperienceField name="guidance" label={t('supervision.guidance')} value={draft.guidance} multiline change={guidance => patch({ guidance })} />
        <ExperienceField name="exception" label={t('supervision.exception')} value={draft.exception} multiline change={exception => patch({ exception })} />
        <ExperienceField name="expiry" label={t('supervision.expiry')} value={expiry} change={setExpiry} />
        {expiresAt === undefined ? <Item title={t('supervision.invalidExpiry')} destructive showChevron={false} /> : null}
        <Item title={t('common.enabled')} showChevron={false} rightElement={<Switch testID="experience-enabled" value={draft.enabled}
            onValueChange={enabled => patch({ enabled })} />} />
        <Item testID="experience-save" title={t('common.save')} disabled={invalid} showChevron={false}
            onPress={() => { if (!invalid && expiresAt !== undefined) props.onSave({ ...draft, expiresAt }); }} />
        <Item testID="experience-cancel" title={t('common.cancel')} onPress={props.onCancel} showChevron={false} />
    </ItemGroup>;
}
