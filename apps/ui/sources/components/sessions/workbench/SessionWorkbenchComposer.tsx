import * as React from 'react';

import { AgentInput } from '@/components/sessions/agentInput';
import { useComposerTextStore, useComposerTextValue } from '@/components/sessions/agentInput/composerTextStore';
import { useDraft } from '@/hooks/session/useDraft';
import { Modal } from '@/modal';
import { getActiveServerAccountScope } from '@/sync/domains/scope/activeServerAccountScope';
import { areServerAccountScopesEqual, type ServerAccountScope } from '@/sync/domains/scope/serverAccountScope';
import { areServerProfileIdentifiersEquivalent } from '@/sync/domains/server/serverProfiles';
import { storage } from '@/sync/domains/state/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';

const NO_SUGGESTION_KINDS = Object.freeze([]);
const NO_SEND_MODES = Object.freeze([]);
const noSuggestions = async () => [];

export type WorkbenchDraft = { insert: (text: string) => void };

export const SessionWorkbenchComposer = React.memo(function SessionWorkbenchComposer(props: Readonly<{
    draft: React.Ref<WorkbenchDraft>;
    sessionId: string;
    scope: ServerAccountScope;
    presented: boolean;
    readOnly: boolean;
    onFocusChange: (focused: boolean) => void;
}>) {
    const textStore = useComposerTextStore(() => '');
    const value = useComposerTextValue(textStore);
    const { setDraftValue, captureDraftForOutboundHandoff, clearDraftForSessionIfCurrentValueMatches } = useDraft(
        props.sessionId,
        textStore,
        { active: props.presented && !props.readOnly },
    );
    const [sending, setSending] = React.useState(false);
    const sendingRef = React.useRef(false);
    React.useImperativeHandle(props.draft, () => ({
        insert(text) {
            const session = storage.getState().sessions[props.sessionId];
            if (!props.presented || props.readOnly || sendingRef.current || !text.trim()) return;
            if (!areServerAccountScopesEqual(getActiveServerAccountScope(), props.scope) || !session?.serverId
                || !areServerProfileIdentifiersEquivalent(session.serverId, props.scope.serverId)
                || session.archivedAt != null || session.accessLevel === 'view' || session.metadata?.supervisionSessionV1) {
                Modal.alert(t('common.error'), t('sessionWorkbench.scopeChanged'));
                return;
            }
            if (textStore.getPrompt()) {
                Modal.alert(t('sessionWorkbench.advice'), t('sessionWorkbench.draftExists'));
                return;
            }
            setDraftValue(text);
        },
    }), [props.presented, props.readOnly, props.scope, props.sessionId, setDraftValue, textStore]);
    const mountedRef = React.useRef(true);
    React.useEffect(() => () => { mountedRef.current = false; }, []);

    const onSend = React.useCallback(() => {
        if (sendingRef.current || !props.presented || props.readOnly || !textStore.getPrompt().trim()) return;
        const currentScope = getActiveServerAccountScope();
        const session = storage.getState().sessions[props.sessionId];
        if (!areServerAccountScopesEqual(currentScope, props.scope)
            || (session?.serverId && !areServerProfileIdentifiersEquivalent(session.serverId, props.scope.serverId))) {
            Modal.alert(t('common.error'), t('sessionWorkbench.scopeChanged'));
            return;
        }
        if (session?.accessLevel === 'view') {
            Modal.alert(t('common.error'), t('session.sharing.permissionApprovalsDisabledReadOnly'));
            return;
        }
        if (session?.archivedAt != null) return;
        const snapshot = captureDraftForOutboundHandoff();
        if (!snapshot || !areServerAccountScopesEqual(snapshot.scope, props.scope)) return;
        sendingRef.current = true;
        setSending(true);
        void sync.submitMessage(props.sessionId, snapshot.text, undefined, undefined, { callerSurface: 'session_composer' })
            .then((result) => {
                if (result.persistence !== 'none' && areServerAccountScopesEqual(getActiveServerAccountScope(), props.scope)) {
                    clearDraftForSessionIfCurrentValueMatches(snapshot);
                }
            })
            .catch((error: unknown) => {
                if (mountedRef.current && areServerAccountScopesEqual(getActiveServerAccountScope(), props.scope)) {
                    Modal.alert(t('common.error'), error instanceof Error ? error.message : t('errors.failedToSendMessage'));
                }
            })
            .finally(() => {
                sendingRef.current = false;
                if (mountedRef.current) setSending(false);
            });
    }, [captureDraftForOutboundHandoff, clearDraftForSessionIfCurrentValueMatches, props.presented, props.readOnly, props.scope, props.sessionId, textStore]);

    React.useEffect(() => () => props.onFocusChange(false), [props.onFocusChange]);

    return <AgentInput
        inlineSubmitMaxLines={4}
        sessionId={props.sessionId}
        submitAccessibilityLabel={t('sessionWorkbench.onlyThisSession')}
        value={value}
        placeholder={t('sessionWorkbench.placeholder')}
        onChangeText={setDraftValue}
        onSend={onSend}
        sendMenuModes={NO_SEND_MODES}
        onInputFocusChange={props.onFocusChange}
        autocompleteKinds={NO_SUGGESTION_KINDS}
        autocompleteSuggestions={noSuggestions}
        focusOnMount={false}
        isSending={sending}
        disabled={!props.presented || props.readOnly}
    />;
});
