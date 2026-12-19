import * as React from 'react';
import { Platform, Pressable, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { Icon } from '@/components/ui/icons/Icon';
import { Text } from '@/components/ui/text/Text';
import { WEB_START_ELLIPSIS_CONTAINER_TEXT_STYLE, WEB_START_ELLIPSIS_CONTENT_TEXT_STYLE } from '@/components/ui/text/webStartEllipsisTextStyles';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { ModalCardFrame } from '@/modal/components/card/ModalCardFrame';
import type { CustomModalInjectedProps } from '@/modal/types';
import type { SessionWorkbenchRow } from '@/sync/domains/session/listing/sessionWorkbenchViewData';
import { t, type TranslationKeyNoParams } from '@/text';
import { getSessionName, getSessionSubtitle } from '@/utils/sessions/sessionUtils';

import { WorkbenchTargetActions } from './WorkbenchTakeover';

const styles = StyleSheet.create(theme => ({
    header: { paddingTop: 2, paddingBottom: 2, paddingRight: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors.border.default },
    identity: { flexDirection: 'row', alignItems: 'center', minHeight: Platform.OS === 'web' ? 40 : 48 },
    icon: { width: 44, alignItems: 'center' },
    heading: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 7, marginRight: 8 },
    title: { ...Typography.rowTitle(), flexShrink: 1, minWidth: 0, color: theme.colors.text.primary },
    badge: { ...Typography.rowMeta(), flexShrink: 0, maxWidth: '55%', borderRadius: 6, overflow: 'hidden', paddingVertical: 2, paddingHorizontal: 6 },
    warning: { backgroundColor: theme.colors.state.warning.background, color: theme.colors.state.warning.onTint },
    working: { backgroundColor: theme.colors.state.success.background, color: theme.colors.state.success.onTint },
    content: { paddingLeft: 44 },
    location: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    filter: { minHeight: Platform.OS === 'web' ? 28 : 44, minWidth: 0, flexShrink: 1, flexDirection: 'row', alignItems: 'center', gap: 5 },
    machine: { maxWidth: '45%' },
    divider: { width: StyleSheet.hairlineWidth, height: 12, backgroundColor: theme.colors.border.default },
    meta: { ...Typography.rowMeta(), flexShrink: 1, color: theme.colors.text.secondary },
    link: { color: theme.colors.text.link },
    details: { minWidth: Platform.OS === 'web' ? 28 : 44, marginLeft: 'auto', alignItems: 'center', justifyContent: 'center' },
    message: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 4 },
    fullDetails: { padding: 16, gap: 12 },
    value: { color: theme.colors.text.primary },
}));

type Details = Readonly<{ title: string; machine: string; project: string; issue?: string; version?: string }>;

function WorkbenchDetails({ onClose, title, machine, project, issue, version }: CustomModalInjectedProps & Details) {
    return <ModalCardFrame title={t('common.details')} onClose={onClose} closeButtonTestID="workbench.details-close" bodyScroll="auto" size="md">
        <View style={styles.fullDetails}>
            <Text selectable style={styles.value}>{title}</Text>
            <Text selectable style={styles.value}>{machine}</Text>
            <Text selectable style={styles.value}>{project}</Text>
            {issue && <Text selectable style={styles.value}>{issue}</Text>}
            {version && <Text selectable style={styles.value}>{t('common.version')} · {version}</Text>}
        </View>
    </ModalCardFrame>;
}

type HeaderProps = Readonly<{
    row: SessionWorkbenchRow;
    presented: boolean;
    machineLabel: string;
    displayPath: string;
    filterByLocation: (kind: 'project' | 'machine', key: string, label: string) => void;
    takeover: React.ReactNode;
    issue: TranslationKeyNoParams | null;
    version?: string;
    processing: boolean;
}>;

function statusLabel({ status, apiFailure }: SessionWorkbenchRow) {
    switch (status) {
        case 'pending': return t('sessionWorkbench.needsYou');
        case 'ready': return t('sessionWorkbench.ready');
        case 'failed': return t(apiFailure ? 'sessionWorkbench.apiFailure' : 'sessionWorkbench.failed');
        case 'working': return t('sessionWorkbench.working');
        default: return null;
    }
}

export function SessionWorkbenchCardHeader(props: HeaderProps) {
    const { theme } = useUnistyles();
    const { row, machineLabel, filterByLocation } = props;
    const { session, projectKey } = row;
    const title = getSessionName(session);
    const machineId = session.metadata?.machineId;
    const project = session.metadata?.path ?? getSessionSubtitle(session);
    const badge = statusLabel(row);
    const showDetails = () => Modal.show({ component: WorkbenchDetails, props: {
        title, machine: machineLabel, project, issue: props.issue ? t(props.issue) : undefined, version: props.version,
    } });
    const detailsLabel = `${t('common.details')} · ${title}`;
    return <View testID="workbench.header" style={styles.header}>
        <WorkbenchTargetActions row={row} presented={props.presented} displayedIssue={props.issue}>
            {(selection, resume) => <>
                <View style={styles.identity}>
                    {selection ?? <View style={styles.icon}><Icon name="code" size={18} color={theme.colors.text.secondary} /></View>}
                    <View style={styles.heading}>
                        <Text style={styles.title} numberOfLines={1}>{title}</Text>
                        {badge && <Text style={[styles.badge, row.status === 'working' ? styles.working : styles.warning]}>{badge}</Text>}
                    </View>
                    {resume ?? props.takeover}
                </View>
                <View style={[styles.location, styles.content]}>
                    {machineId ? <Pressable testID="workbench.filter-machine" style={[styles.filter, styles.machine]} accessibilityRole="button"
                        accessibilityLabel={`${t('sessionWorkbench.machineOnly')} · ${machineLabel}`}
                        onPress={() => filterByLocation('machine', machineId, machineLabel)}>
                        <Icon name="desktop" size={14} color={theme.colors.text.link} />
                        <Text style={[styles.meta, styles.link]} numberOfLines={1} ellipsizeMode="middle">{machineLabel}</Text>
                    </Pressable> : <Text style={[styles.meta, styles.machine]} numberOfLines={1}>{machineLabel}</Text>}
                    <View style={styles.divider} />
                    {projectKey ? <Pressable testID="workbench.filter-project" style={styles.filter} accessibilityRole="button"
                        accessibilityLabel={`${t('sessionWorkbench.projectOnly')} · ${machineLabel} · ${project}`}
                        onPress={() => filterByLocation('project', projectKey, `${machineLabel} · ${project}`)}>
                        <Icon name="folder" size={14} color={theme.colors.text.link} />
                        <Text style={[styles.meta, styles.link, Platform.OS === 'web' && WEB_START_ELLIPSIS_CONTAINER_TEXT_STYLE]}
                            numberOfLines={1} ellipsizeMode="head">
                            {Platform.OS === 'web'
                                ? <Text style={WEB_START_ELLIPSIS_CONTENT_TEXT_STYLE}>{props.displayPath || project}</Text>
                                : props.displayPath || project}
                        </Text>
                    </Pressable> : <Text style={styles.meta} numberOfLines={1}>{project}</Text>}
                    <Pressable testID="workbench.header-details" accessibilityRole="button" accessibilityLabel={detailsLabel}
                        style={[styles.filter, styles.details]} onPress={showDetails}>
                        <Icon name="info" size={16} color={theme.colors.text.secondary} />
                    </Pressable>
                </View>
            </>}
        </WorkbenchTargetActions>
        {props.issue && <View style={[styles.content, styles.message]}>
            <Text style={styles.meta}>{t(props.issue)}</Text>
        </View>}
        {props.processing && <Text style={[styles.content, styles.meta, { color: theme.colors.state.success.onTint }]}>{t('sessionWorkbench.supervisorHandling')}</Text>}
        {row.overlappingWrite && <Text style={[styles.content, styles.meta, { color: theme.colors.state.warning.onTint }]}>{t('sessionWorkbench.overlappingWrite')}</Text>}
    </View>;
}
