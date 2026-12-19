import * as React from 'react';
import { useSessionMessages } from '@/sync/domains/state/storage';
import { readSessionDevServices } from './sessionDevServices';

const EMPTY: readonly string[] = [];

export function useSessionDevServices(sessionId: string, presented: boolean): readonly string[] {
    const { messages } = useSessionMessages(sessionId, { enabled: presented });
    return React.useMemo(() => presented ? readSessionDevServices(messages) : EMPTY, [messages, presented]);
}
