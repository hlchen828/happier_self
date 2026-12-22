import * as React from 'react';
import { Pressable, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { useSessionListSelectionActions, useSessionListSelectionState } from '@/components/sessions/shell/selection/SessionListSelectionContext';
import { RoundButton } from '@/components/ui/buttons/RoundButton';
import { SessionListVirtualizedList } from '@/components/ui/lists/flashListCompat/SessionListVirtualizedList';
import { Text, TextInput } from '@/components/ui/text/Text';
import { Typography } from '@/constants/Typography';
import type { useSupervisionRuntime } from '@/hooks/session/useSupervisionRuntime';
import { Modal, type CustomModalInjectedProps } from '@/modal';
import type { ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import { t } from '@/text';

import { dispatchIssue, dispatchTarget, isDispatchText, sendFollowUp, type DispatchContext, type DispatchResult, type DispatchTarget } from './workbenchDispatchFlow';

type Props = Readonly<{
    scope: ServerAccountScope;
    rows: readonly SessionWorkbenchRow[];
    runtime: ReturnType<typeof useSupervisionRuntime>;
}>;

const styles = StyleSheet.create(theme => ({
    control: { minHeight: 48, justifyContent: 'center', paddingHorizontal: 8 },
    link: { color: theme.colors.text.link, fontWeight: '600' },
    body: { flex: 1, paddingHorizontal: 16, paddingVertical: 12, gap: 12 },
    header: { gap: 8, paddingBottom: 12 },
    title: { color: theme.colors.text.primary, fontWeight: '600' },
    message: { color: theme.colors.text.primary },
    input: { ...Typography.default(), flexShrink: 1, minHeight: 96, textAlignVertical: 'top', backgroundColor: theme.colors.input.background,
        color: theme.colors.input.text, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, borderWidth: 1, borderColor: theme.colors.border.default },
    row: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors.border.default, paddingVertical: 12, gap: 4 },
    note: { ...Typography.rowMeta(), color: theme.colors.text.secondary },
    error: { color: theme.colors.state.danger.onTint },
    actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'flex-end', alignItems: 'center' },
    action: { flexShrink: 1 },
}));

export function WorkbenchDispatch({ scope, rows, runtime }: Props) {
    const { selectedKeys } = useSessionListSelectionState();
    const selection = useSessionListSelectionActions();
    const selected = React.useMemo(() => {
        const matches = new Map<string, SessionWorkbenchRow>();
        if (selectedKeys.size) for (const row of rows) if (selectedKeys.has(row.key)) matches.set(row.key, row);
        return matches;
    }, [rows, selectedKeys]);
    const current = React.useRef({ selected, supervisor: runtime.state?.sessionId });
    React.useLayoutEffect(() => { current.current = { selected, supervisor: runtime.state?.sessionId }; }, [selected, runtime.state?.sessionId]);
    const modal = React.useRef<{ id: string } | null>(null);
    React.useLayoutEffect(() => () => {
        if (modal.current) Modal.hide(modal.current.id);
        modal.current = null;
    }, [scope.accountId, scope.serverId, runtime.supported]);
    if (!runtime.supported || !selected.size) return null;
    const open = () => {
        if (modal.current) return;
        const targets = new Map<string, DispatchTarget>();
        for (const row of selected.values()) {
            if (selection.isSelected(row.key) && !targets.has(row.sessionId)) targets.set(row.sessionId, dispatchTarget(row));
        }
        if (!targets.size) return;
        // The departing dialog can stay mounted during its close animation.
        const dialog = { id: '' };
        const context: DispatchContext = {
            scope, runtime,
            currentRow: key => modal.current === dialog && selection.isSelected(key) ? current.current.selected.get(key) : undefined,
            currentSupervisor: () => current.current.supervisor,
        };
        const dismiss = () => { if (modal.current === dialog) modal.current = null; };
        dialog.id = Modal.show({ component: DispatchDialog, props: { context, targets: [...targets.values()], dismiss },
            chrome: { kind: 'card', title: t('sessionWorkbench.dispatch.title'), layout: 'fill', bodyScroll: 'none', dimensions: { size: 'md' } },
            closeOnBackdrop: false, onRequestClose: dismiss });
        if (dialog.id) modal.current = dialog;
    };
    return <Pressable testID="workbench-dispatch" accessibilityRole="button" onPress={open} style={styles.control}>
        <Text style={styles.link}>{t('sessionWorkbench.dispatch.title')}</Text>
    </Pressable>;
}

type DialogProps = CustomModalInjectedProps & Readonly<{
    context: DispatchContext;
    targets: readonly DispatchTarget[];
    dismiss: () => void;
}>;

function DispatchDialog({ context, targets, dismiss, onClose }: DialogProps) {
    const [draft, setDraft] = React.useState('');
    const [preview, setPreview] = React.useState<readonly DispatchTarget[] | null>(null);
    const [results, setResults] = React.useState<ReadonlyMap<string, DispatchResult>>(() => new Map());
    const [sending, setSending] = React.useState(false);
    const submitted = React.useRef(false);
    const mounted = React.useRef(false);
    React.useLayoutEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);
    const review = () => {
        if (!isDispatchText(draft)) return;
        const excluded = new Map<string, DispatchResult>();
        const eligible = targets.filter(target => {
            const issue = dispatchIssue(context, target);
            if (issue) excluded.set(target.row.sessionId, { status: 'failed', issue });
            return !issue;
        });
        setResults(excluded);
        setPreview(eligible);
    };
    const confirm = async () => {
        if (!preview?.length || submitted.current || !mounted.current) return;
        submitted.current = true;
        setSending(true);
        for (const target of preview) {
            const result = await sendFollowUp(context, target, draft.trim());
            if (!mounted.current) return;
            setResults(previous => new Map(previous).set(target.row.sessionId, result));
        }
        setSending(false);
    };
    const count = preview?.length ?? targets.length;
    const finished = submitted.current && !sending;
    const partial = finished && Array.from(results.values()).some(result => result.status !== 'delivered');
    const renderTarget = React.useCallback(({ item }: { item: DispatchTarget }) => {
        const id = item.row.sessionId;
        const result = results.get(id);
        return <View style={styles.row}>
            <Text style={styles.title}>{item.name}</Text>
            <Text style={styles.note}>{item.host === item.machineId ? item.machineId : `${item.host} · ${item.machineId}`}</Text>
            <Text style={styles.note}>{item.path}</Text>
            <Text style={styles.note}>{id}</Text>
            {result && <Text testID={`dispatch-${id}-${result.status}`} style={result.status === 'failed' ? styles.error : styles.message}>
                {t(`sessionWorkbench.dispatch.${result.status}`)}{result.issue ? ` · ${t(result.issue)}` : null}
            </Text>}
        </View>;
    }, [results]);
    return <View style={styles.body}>
        {!preview ? <>
            <Text style={styles.title}>{t('sessionWorkbench.selectedCount', { count })}</Text>
            <Text style={styles.message}>{t('sessionWorkbench.dispatch.message')}</Text>
            <TextInput testID="dispatch-message" accessibilityLabel={t('sessionWorkbench.dispatch.message')} multiline
                style={styles.input} value={draft} onChangeText={setDraft} />
            {!!draft.trim() && !isDispatchText(draft) && <Text style={styles.error}>{t('sessionWorkbench.dispatch.plainText')}</Text>}
            <RoundButton title={t('sessionWorkbench.dispatch.preview')} testID="dispatch-preview" titleNumberOfLines="complete"
                disabled={!isDispatchText(draft)} onPress={review} />
        </> : <>
            <SessionListVirtualizedList data={targets} renderItem={renderTarget} keyExtractor={(item: DispatchTarget) => item.row.sessionId}
                extraData={results} ListHeaderComponent={<View style={styles.header}>
                    <Text style={styles.note}>{t('sessionWorkbench.dispatch.message')}</Text>
                    <Text selectable style={styles.message}>{draft.trim()}</Text>
                    <Text style={styles.note}>{t('sessionWorkbench.dispatch.notice')}</Text>
                </View>} />
            {sending || finished ? <Text accessibilityLiveRegion="polite" style={styles.message}>
                {t(sending ? 'sessionWorkbench.dispatch.sending' : partial ? 'sessionWorkbench.dispatch.partial' : 'sessionWorkbench.dispatch.delivered')}
            </Text> : null}
            <View style={styles.actions}>
                {!finished && !sending && <>
                    <Pressable testID="dispatch-edit" accessibilityRole="button" style={styles.control} onPress={() => setPreview(null)}>
                        <Text style={styles.link}>{t('common.edit')}</Text>
                    </Pressable>
                    <RoundButton testID="dispatch-confirm" title={t('sessionWorkbench.dispatch.confirm', { count })} titleNumberOfLines="complete"
                        style={styles.action} disabled={!count} onPress={() => void confirm()} />
                </>}
                {finished && <RoundButton title={t('common.close')} onPress={() => { dismiss(); onClose(); }} />}
            </View>
        </>}
    </View>;
}
