import * as React from 'react';
import { useUnistyles } from 'react-native-unistyles';
import { ItemGroup } from '@/components/ui/lists/ItemGroup';
import { Item } from '@/components/ui/lists/Item';
import { Modal } from '@/modal';
import { t } from '@/text';
import { Icon } from '@/components/ui/icons/Icon';
import { clearDaemonMemoryIndex } from '@/sync/domains/memory/fetchDaemonMemorySettings';

export const MemorySettingsPrivacySection = React.memo(function MemorySettingsPrivacySection(props: Readonly<{
    serverId: string;
    machineId: string;
    onCleared: () => Promise<void>;
    isCurrent: () => boolean;
}>) {
    const { theme } = useUnistyles();
    const [clearing, setClearing] = React.useState(false);
    const clear = async () => {
        if (clearing || !props.isCurrent()) return;
        const confirmed = await Modal.confirm(t('memorySearchSettings.clear.title'), t('memorySearchSettings.clear.description'),
            { confirmText: t('common.delete'), destructive: true });
        if (!confirmed || !props.isCurrent()) return;
        setClearing(true);
        try {
            await clearDaemonMemoryIndex({ serverId: props.serverId, machineId: props.machineId, isCurrent: props.isCurrent });
            if (props.isCurrent()) await props.onCleared();
        } catch {
            if (props.isCurrent()) await Modal.alert(t('common.error'), t('errors.operationFailed'));
        } finally { setClearing(false); }
    };
    return (
        <ItemGroup title={t('memorySearchSettings.privacy.groupTitle')} footer={t('memorySearchSettings.clear.description')}>
            <Item testID="memory-settings-clear-index" title={t('memorySearchSettings.clear.title')}
                subtitle={clearing ? t('common.loading') : t('memorySearchSettings.clear.subtitle')}
                icon={<Icon name="trash" size={29} color={theme.colors.state.danger.foreground} />}
                disabled={clearing} onPress={clear} showChevron={false} />
        </ItemGroup>
    );
});
