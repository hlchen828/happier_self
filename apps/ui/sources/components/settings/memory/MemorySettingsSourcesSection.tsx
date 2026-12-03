import * as React from 'react';
import type { MemoryNativeSourceRootV1, MemorySettingsV1 } from '@happier-dev/protocol';
import { ItemGroup } from '@/components/ui/lists/ItemGroup';
import { Item } from '@/components/ui/lists/Item';
import { DropdownMenu } from '@/components/ui/forms/dropdown/DropdownMenu';
import { Switch } from '@/components/ui/forms/Switch';
import { Modal } from '@/modal';
import { randomUUID } from '@/platform/randomUUID';
import { t } from '@/text';

const EMPTY_ROOTS: MemoryNativeSourceRootV1[] = [];

export const MemorySettingsSourcesSection = React.memo(function MemorySettingsSourcesSection(props: Readonly<{
    settings: MemorySettingsV1;
    writeSettings: (settings: MemorySettingsV1) => Promise<void>;
}>) {
    const roots = props.settings.nativeSources ?? EMPTY_ROOTS;
    const [selectedId, setSelectedId] = React.useState('');
    const [agentId, setAgentId] = React.useState<MemoryNativeSourceRootV1['agentId']>('claude');
    const [kind, setKind] = React.useState<MemoryNativeSourceRootV1['kind']>('native_memory');
    const [open, setOpen] = React.useState<'source' | 'agent' | 'kind' | null>(null);
    const selected = roots.find((root) => root.id === selectedId) ?? roots[0];
    const items = React.useMemo(() => roots.map((root) => ({ id: root.id, title: root.configRootId, subtitle: root.rootPath })), [roots]);
    const writeRoots = async (nativeSources: MemoryNativeSourceRootV1[]) => {
        try { await props.writeSettings({ ...props.settings, nativeSources }); }
        catch { await Modal.alert(t('common.error'), t('errors.operationFailed')); }
    };
    const add = async () => {
        const rootPath = await Modal.prompt(t('common.path'), t('memorySearchSettings.sources.description'));
        if (typeof rootPath !== 'string' || !rootPath.trim()) return;
        const configRootId = await Modal.prompt(t('memorySearchSettings.sources.configRoot'), t('memorySearchSettings.sources.configRootHelp'));
        if (typeof configRootId !== 'string' || !configRootId.trim()) return;
        const project = await Modal.prompt(t('memorySearchSettings.sources.project'), t('memorySearchSettings.sources.projectHelp'));
        if (typeof project !== 'string') return;
        const id = randomUUID();
        await writeRoots([...roots, { id, enabled: false, agentId, kind, rootPath: rootPath.trim(), configRootId: configRootId.trim(), project: project.trim() || null }]);
        setSelectedId(id);
    };
    return <ItemGroup title={t('memorySearchSettings.sources.title')} footer={t('memorySearchSettings.sources.description')}>
        <DropdownMenu open={open === 'agent'} onOpenChange={(value) => setOpen(value ? 'agent' : null)} selectedId={agentId}
            items={[
                { id: 'claude', title: t('agentInput.agent.claude') },
                { id: 'codex', title: t('agentInput.agent.codex') },
                { id: 'hermes', title: t('memorySearchSettings.sources.hermes') },
            ]}
            onSelect={(id) => { if (id === 'claude' || id === 'codex' || id === 'hermes') setAgentId(id); setOpen(null); }}
            itemTrigger={{ title: t('memorySearchSettings.sources.agent') }} />
        <DropdownMenu open={open === 'kind'} onOpenChange={(value) => setOpen(value ? 'kind' : null)} selectedId={kind}
            items={[{ id: 'native_memory', title: t('memorySearchSettings.sources.nativeMemory') }, { id: 'instruction', title: t('memorySearchSettings.sources.instruction') }]}
            onSelect={(id) => { setKind(id === 'instruction' ? 'instruction' : 'native_memory'); setOpen(null); }}
            itemTrigger={{ title: t('memorySearchSettings.sources.kind') }} />
        <Item testID="memory-native-source-add" title={t('common.add')} onPress={add} />
        {selected ? <>
            <DropdownMenu open={open === 'source'} onOpenChange={(value) => setOpen(value ? 'source' : null)} selectedId={selected.id}
                items={items} search onSelect={(id) => { setSelectedId(id); setOpen(null); }}
                itemTrigger={{ title: selected.configRootId }} />
            <Item title={selected.rootPath} subtitle={[selected.agentId, t(selected.kind === 'instruction' ? 'memorySearchSettings.sources.instruction' : 'memorySearchSettings.sources.nativeMemory'), selected.project].filter(Boolean).join(' · ')}
                rightElement={<Switch testID="memory-native-source-enabled" value={selected.enabled} onValueChange={(enabled) => {
                    void writeRoots(roots.map((root) => root.id === selected.id ? { ...root, enabled } : root));
                }} />} showChevron={false} />
            <Item title={t('common.remove')} onPress={() => writeRoots(roots.filter((root) => root.id !== selected.id))} />
        </> : null}
    </ItemGroup>;
});
