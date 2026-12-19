import { useManagedAdministrator } from '@/hooks/server/useManagedAdministrator';
import * as React from 'react';
import { useRouter } from 'expo-router';
import { useFeatureEnabled } from '@/hooks/server/useFeatureEnabled';
import { Item } from '@/components/ui/lists/Item';
import { t } from '@/text';

export function ManagedAccountsEntry() {
    const enabled = useFeatureEnabled('accounts.machineAccess');
    return enabled ? <ManagedAdminEntry /> : null;
}
function ManagedAdminEntry() {
    const router = useRouter();
    if (!useManagedAdministrator(true)) return null;
    return <Item testID="settings-managed-accounts" title={t('managedAccounts.title')} subtitle={t('managedAccounts.members')}
        onPress={() => router.push('/settings/managed-accounts')} />;
}
