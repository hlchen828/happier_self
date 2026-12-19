import * as React from 'react';
import { View } from 'react-native';
import { SearchHeader } from '@/components/ui/forms/SearchHeader';
import { FlashList } from '@/components/ui/lists/flashListCompat/FlashListCompat';
import { Item } from '@/components/ui/lists/Item';
import { t } from '@/text';

export type ExperienceChoice = Readonly<{ id: string; title: string; subtitle: string; keywords?: string }>;
const choiceKey = (item: ExperienceChoice) => item.id;

/** Only mount while the user is selecting a record. Keep the scroll surface bounded on small screens. */
export function ExperienceChoices(props: Readonly<{
    items: readonly ExperienceChoice[];
    onSelect: (id: string) => void;
}>) {
    const [query, setQuery] = React.useState('');
    const filtered = React.useMemo(() => {
        const term = query.trim().toLowerCase();
        return props.items.filter(item => !term || [item.title, item.subtitle, item.keywords, item.id]
            .some(value => value?.toLowerCase().includes(term)));
    }, [props.items, query]);
    const { onSelect } = props;
    const renderItem = React.useCallback(({ item }: { item: ExperienceChoice }) => (
        <Item testID={`experience-choice-${item.id}`} title={item.title} subtitle={item.subtitle}
            onPress={() => onSelect(item.id)} showChevron={false} />
    ), [onSelect]);
    return <View>
        <SearchHeader value={query} onChangeText={setQuery} placeholder={t('supervision.searchExperience')} />
        {filtered.length ? <View style={{ height: 236 }}>
            <FlashList data={filtered} renderItem={renderItem} keyExtractor={choiceKey}
                estimatedItemSize={72} keyboardShouldPersistTaps="handled" nestedScrollEnabled />
        </View> : <Item title={t('common.noMatches')} showChevron={false} />}
    </View>;
}
