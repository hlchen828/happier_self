import * as React from 'react';
import { Pressable, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import type { SupervisionDecisionV1 } from '@happier-dev/protocol';
import { Text } from '@/components/ui/text/Text';
import { t } from '@/text';
import { decisionReason, decisionTitle } from '@/utils/sessions/supervisionDecisionTitle';
import type { WorkbenchDraft } from './SessionWorkbenchComposer';

const styles = StyleSheet.create(theme => ({
    region: { padding: 12, gap: 6, borderRadius: 8, backgroundColor: theme.colors.background.canvas },
    label: { color: theme.colors.text.secondary },
    title: { fontWeight: '600', color: theme.colors.text.primary },
    body: { color: theme.colors.text.primary },
    actions: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 16 },
    button: { minHeight: 44, minWidth: 44, justifyContent: 'center' },
    link: { color: theme.colors.text.link },
}));

export function WorkbenchDecision({ decision, current, editable, draft, ignore }: Readonly<{
    decision: SupervisionDecisionV1;
    current: boolean;
    editable: boolean;
    draft: React.RefObject<WorkbenchDraft | null>;
    ignore: (id: string) => void;
}>) {
    const text = decision.action === 'workbench.inspect' || decision.action === 'session.message.send';
    const reason = decisionReason(decision);
    return <View style={styles.region} testID="workbench.decision">
        <Text style={styles.title}>{t(current ? 'sessionWorkbench.advice' : 'sessionWorkbench.priorDecision')}</Text>
        <Text style={styles.label}>{decisionTitle(decision)}</Text>
        {decision.summary && <Text selectable style={styles.body}>{decision.summary}</Text>}
        {!!reason && <Text selectable style={styles.label}>{reason}</Text>}
        {current && !text && <Text style={styles.label}>{t('sessionWorkbench.checkRequest')}</Text>}
        <View style={styles.actions}>
            {current && editable && text && !!decision.summary.trim() && <Pressable accessibilityRole="button" testID="workbench.adopt"
                style={styles.button} onPress={() => draft.current?.insert(decision.summary)}>
                <Text style={styles.link}>{t('sessionWorkbench.addToDraft')}</Text>
            </Pressable>}
            <Pressable accessibilityRole="button" testID="workbench.ignore" style={styles.button} onPress={() => ignore(decision.id)}>
                <Text style={styles.label}>{t('sessionWorkbench.ignore')}</Text>
            </Pressable>
        </View>
    </View>;
}
