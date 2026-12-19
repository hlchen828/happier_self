import * as React from 'react';
import { Stack } from 'expo-router';

import { SessionWorkbenchScreen } from '@/components/sessions/workbench/SessionWorkbenchScreen';
import { t } from '@/text';

export default function SessionWorkbenchRoute() {
    return <>
        <Stack.Screen options={{ title: t('sessionWorkbench.title'), headerShown: false }} />
        <SessionWorkbenchScreen />
    </>;
}
