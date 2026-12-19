import * as React from 'react';
import { View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { BROWSER_MAX_EDGE, BROWSER_MAX_PIXELS, type SessionBrowserReply } from '@happier-dev/protocol';
import { Text } from '@/components/ui/text/Text';
import { t } from '@/text';
import { activeBrowserTab, type BrowserPage, type Invoke, type SurfaceInput } from './useBrowserCommands';
import { BrowserSurface } from './BrowserSurface';

export type SurfaceProps = Readonly<{
    image: Readonly<{ id: number; jpeg: string; complete: (decoded: boolean) => void }> | null;
    interactive: boolean;
    enabled: boolean;
    manual: boolean;
    input: SurfaceInput;
}>;

export function BrowserFrame(props: Readonly<{
    page: BrowserPage; input: SurfaceInput; invoke: Invoke; manual: boolean; enabled: boolean; controller: boolean; pending: boolean;
    ready: boolean; paintedRevision: string | null; onPaint: (revision: string) => void;
    frame: (reply: SessionBrowserReply, revision: string) => void; fail: (error: unknown, revision: string) => void;
}>) {
    const { page, input, invoke, frame, fail, controller, pending } = props;
    const { revision } = page;
    const [image, setImage] = React.useState<SurfaceProps['image']>(null);
    const imageId = React.useRef(0);
    const { ready, paintedRevision, onPaint } = props;
    const [retrying, setRetrying] = React.useState(false);
    const [size, setSize] = React.useState({ width: 0, height: 0 });
    const tab = activeBrowserTab(page);
    const viewport = tab?.viewport;
    const interactive = !!viewport;
    const blocked = !!(tab?.dialog || tab?.unresponsive);
    React.useEffect(() => {
        if (pending || blocked || tab?.deferResize || !controller || !interactive || !size.width || !size.height) return;
        const scale = Math.min(1, BROWSER_MAX_EDGE / Math.max(size.width, size.height), Math.sqrt(BROWSER_MAX_PIXELS / (size.width * size.height)));
        const width = Math.max(1, Math.floor(size.width * scale));
        const height = Math.max(1, Math.floor(size.height * scale));
        if (viewport.width !== width || viewport.height !== height) input({ action: 'resize', width, height });
    }, [input, interactive, controller, size, revision, pending, blocked, tab?.deferResize]);
    React.useEffect(() => {
        let active = true;
        let decoding: ((ok: boolean) => void) | undefined;
        const stream = async () => {
            let after = '';
            let restarting = false;
            setRetrying(false);
            while (active) {
                const reply = await invoke({ action: 'frame', after }, revision);
                if (!active) break;
                frame(reply, revision);
                if (!reply.ok || reply.closed || reply.revision !== revision) break;
                const { jpeg, frameId } = reply;
                if (jpeg && frameId) {
                    // Return the daemon's frame credit only after painting. Faster arrivals
                    // must not keep cancelling the first decode on a slow device.
                    const decoded = await new Promise<boolean>(complete => {
                        decoding = complete;
                        setImage({ id: ++imageId.current, jpeg, complete });
                    });
                    decoding = undefined;
                    if (!active) break;
                    if (decoded) {
                        if (!after) onPaint(revision);
                        setRetrying(false);
                        restarting = false;
                        after = frameId;
                        continue;
                    }
                } else {
                    const current = activeBrowserTab(reply);
                    // Idle heartbeats are normal after the first frame or during a site prompt.
                    if (after || current?.dialog || current?.unresponsive || current?.recovering) continue;
                }
                // Ask for a fresh stream, not the failed image. If even that stream
                // has no usable first pixels, offer reconnect instead of looping forever.
                if (restarting) throw new Error('Browser frame unavailable');
                restarting = true;
                setRetrying(true);
                after = '';
            }
        };
        void stream().catch(error => { if (active) fail(error, revision); });
        return () => { active = false; decoding?.(false); };
    }, [invoke, revision, frame, fail, onPaint]);
    const ratio = viewport ? viewport.width / viewport.height : 1.6;
    const fit = !controller || !interactive;
    const recovering = retrying || tab?.recovering;
    return <View style={styles.frame} onLayout={({ nativeEvent: { layout } }) => {
        const width = Math.round(layout.width);
        const height = Math.round(layout.height);
        if (width && height) setSize(old => old.width === width && old.height === height ? old : { width, height });
    }}>
        <View style={fit ? { width: Math.min(size.width, size.height * ratio), height: Math.min(size.height, size.width / ratio) } : styles.fill}>
            <BrowserSurface image={image} interactive={interactive} enabled={props.enabled && ready && !blocked && !retrying} manual={props.manual} input={input} />
        </View>
        {!blocked && (!ready || recovering) && <Text testID="session-browser:loading" accessibilityLiveRegion="polite" pointerEvents="none"
            style={[styles.status, paintedRevision !== null && styles.refreshing]}>{recovering ? t('sessionBrowser.recovering') : t('common.loading')}</Text>}
    </View>;
}

const styles = StyleSheet.create(theme => ({
    frame: { flex: 1, minHeight: 0, overflow: 'hidden', alignItems: 'center', justifyContent: 'center', backgroundColor: theme.colors.surface.inset },
    fill: { width: '100%', height: '100%' },
    status: { position: 'absolute', padding: 10, color: theme.colors.text.secondary, backgroundColor: theme.colors.surface.inset },
    refreshing: { top: 0 },
}));
