import * as React from 'react';
import { Stack, useLocalSearchParams } from 'expo-router';
import SessionBrowserPane from '@/components/sessions/browser/SessionBrowserPane';
import { useSessionRouteServerScope } from '@/hooks/session/sessionRouteServerScope';
import { useHydrateSessionForRoute } from '@/hooks/session/useHydrateSessionForRoute';
import { isSessionRouteHydrationAvailable } from '@/sync/domains/session/sessionRouteHydrationState';
import { t } from '@/text';

export default function SessionBrowserRoute() {
    const params = useLocalSearchParams<{ id: string; serverId?: string }>();
    const sessionId = String(params.id ?? '').trim();
    const scope = useSessionRouteServerScope(params);
    const hydration = useHydrateSessionForRoute(sessionId, 'SessionBrowserRoute.ensureSessionVisible', scope.hydrationOptions);
    return <>
        <Stack.Screen options={{ title: t('sessionBrowser.title') }} />
        {isSessionRouteHydrationAvailable(hydration) && <SessionBrowserPane sessionId={sessionId} serverId={scope.serverId} fullscreen />}
    </>;
}
