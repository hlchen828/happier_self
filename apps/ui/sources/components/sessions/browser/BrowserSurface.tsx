import * as React from 'react';
import { Image, View, type GestureResponderEvent } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { TextInput } from '@/components/ui/text/Text';
import { t } from '@/text';
import type { SurfaceProps } from './BrowserFrame';

export function BrowserSurface({ image, enabled, interactive, input }: SurfaceProps) {
    const [painted, setPainted] = React.useState<SurfaceProps['image']>(null);
    const keyboard = React.useRef<React.ElementRef<typeof TextInput>>(null);
    const size = React.useRef({ width: 0, height: 0 });
    const gesture = React.useRef<{ x: number; y: number; scroll: boolean } | null>(null);
    React.useLayoutEffect(() => {
        if (!enabled) gesture.current = null;
    }, [enabled]);
    const point = (x: number, y: number) => ({ x: Math.min(1, Math.max(0, x / size.current.width)), y: Math.min(1, Math.max(0, y / size.current.height)) });
    const move = ({ nativeEvent: { locationX: x, locationY: y } }: GestureResponderEvent) => {
        const last = gesture.current;
        if (!enabled || !last) return;
        const delta = { deltaX: last.x - x, deltaY: last.y - y };
        if (!last.scroll && Math.hypot(delta.deltaX, delta.deltaY) < 5) return;
        gesture.current = { x, y, scroll: true };
        input(interactive ? { action: 'touch', phase: 'move', ...point(x, y) } : { action: 'scroll', ...delta });
    };
    return <View testID="session-browser:frame" style={styles.fill} accessibilityLabel={t('sessionBrowser.title')}
        onLayout={event => { size.current = event.nativeEvent.layout; }}
        onStartShouldSetResponder={() => enabled}
        onResponderGrant={({ nativeEvent: { locationX: x, locationY: y } }) => {
            if (!enabled) return;
            gesture.current = { x, y, scroll: false };
            if (interactive) input({ action: 'touch', phase: 'start', ...point(x, y) });
        }}
        onResponderMove={move} onResponderTerminate={() => {
            if (!gesture.current) return;
            gesture.current = null;
            if (interactive) input({ action: 'touch', phase: 'cancel', x: 0, y: 0 });
        }}
        onResponderRelease={() => {
            const tap = gesture.current;
            gesture.current = null;
            if (!enabled || !tap || (tap.scroll && !interactive)) return;
            const pos = point(tap.x, tap.y);
            input(interactive ? { action: 'touch', phase: 'end', ...pos } : { action: 'click', ...pos }, reply => {
                if (tap.scroll) return;
                if (reply.tabs.find(tab => tab.id === reply.activeTab)?.editable !== false) keyboard.current?.focus();
                else keyboard.current?.blur();
            });
        }}>
        {/* Keep the last decoded native view mounted below its replacement until onLoad. */}
        {[painted, image !== painted ? image : null].map(frame => frame && <Image key={frame.id} fadeDuration={0}
            source={{ uri: `data:image/jpeg;base64,${frame.jpeg}` }} resizeMode="stretch" style={styles.image}
            onLoad={() => {
                setPainted(current => current && current.id >= frame.id ? current : frame);
                frame.complete(true);
            }} onError={() => frame.complete(false)} />)}
        {enabled && <TextInput ref={keyboard} style={styles.keyboard} accessibilityLabel={t('sessionBrowser.text')} pointerEvents="none"
            autoCorrect={false} autoComplete="off" importantForAutofill="no" spellCheck={false} autoCapitalize="none" submitBehavior="submit"
            onKeyPress={({ nativeEvent }) => { if (nativeEvent.key === 'Backspace') input({ action: 'key', key: 'Backspace' }); }}
            onSubmitEditing={() => input({ action: 'key', key: 'Enter' })}
            onChangeText={text => {
                if (text) { input({ action: 'text', text }); keyboard.current?.clear(); }
            }} />}
    </View>;
}

const styles = StyleSheet.create(() => ({
    fill: { height: '100%', width: '100%' },
    image: { position: 'absolute', height: '100%', width: '100%' },
    keyboard: { position: 'absolute', width: 1, height: 1, opacity: 0 },
}));
