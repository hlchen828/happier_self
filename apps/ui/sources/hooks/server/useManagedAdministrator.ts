import * as React from 'react';
import { useFocusEffect } from '@react-navigation/native';
import { useAuth } from '@/auth/context/AuthContext';
import { useActiveServerSnapshot } from '@/hooks/server/useActiveServerSnapshot';
import { createManagedAccountClient } from '@/sync/api/account/apiManagedAccounts';
import { subscribeManagedAccessChanged } from '@/sync/runtime/managedAccessChanged';

export function useManagedAdministrator(enabled: boolean) {
    const { credentials, credentialsScope } = useAuth();
    const server = useActiveServerSnapshot();
    const [access, setAccess] = React.useState<Readonly<{ admin: boolean; generation: number; token: string }> | null>(null);
    const scoped = credentialsScope?.serverId === server.serverId && credentialsScope.serverUrl === server.serverUrl && credentialsScope.generation === server.generation;
    useFocusEffect(React.useCallback(() => {
        if (!enabled || !credentials || !credentialsScope || !scoped) return;
        const controller = new AbortController();
        const refresh = () => {
            void createManagedAccountClient(credentials, credentialsScope, { signal: controller.signal }).getAccess().then((value) => {
                if (!controller.signal.aborted) setAccess({ admin: value.managed && value.role === 'admin', generation: server.generation, token: credentials.token });
            }).catch(() => { if (!controller.signal.aborted) setAccess(null); });
        };
        refresh();
        const unsubscribe = subscribeManagedAccessChanged(server.serverId, refresh);
        return () => { controller.abort(); unsubscribe(); };
    }, [enabled, credentials, credentialsScope, scoped, server.serverId, server.generation]));
    return enabled && scoped && access?.admin === true && access.generation === server.generation && access.token === credentials?.token;
}
