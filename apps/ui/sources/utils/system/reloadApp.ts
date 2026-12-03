import { reloadAppAsync } from 'expo';
import { Platform } from 'react-native';

/** Refresh the current application, never activate a downloaded Expo update. */
export async function reloadApp(): Promise<void> {
    if (Platform.OS === 'web') {
        window.location.reload();
        return;
    }
    await reloadAppAsync();
}
