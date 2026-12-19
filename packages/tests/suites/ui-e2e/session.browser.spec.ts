import { expect, test } from '@playwright/test';
import { once } from 'node:events';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

import { createRunDirs } from '../../src/testkit/runDir';
import { fakeClaudeFixturePath } from '../../src/testkit/fakeClaude';
import { startServerLight } from '../../src/testkit/process/serverLight';
import { startUiWeb, resolveUiWebBeforeAllTimeoutMs } from '../../src/testkit/process/uiWeb';
import { authenticateAndStartDaemon } from '../../src/testkit/uiE2e/authenticateAndStartDaemon';
import { spawnSessionFromDaemon } from '../../src/testkit/uiE2e/spawnSessionFromDaemon';
import { appendBrowserDiagnostics, collectBrowserDiagnostics } from '../../src/testkit/uiE2e/browserDiagnostics';
import { gotoDomContentLoadedWithRetries, normalizeLoopbackBaseUrl } from '../../src/testkit/uiE2e/pageNavigation';

const run = createRunDirs({ runLabel: 'ui-e2e' });
test.use({
    viewport: { width: 1600, height: 1100 },
    launchOptions: process.env.HAPPIER_E2E_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.HAPPIER_E2E_CHROMIUM_EXECUTABLE_PATH } : {},
});

test('opens an encrypted workbench browser, requires consent to share sign-in and returns control to the owner', async ({ page }) => {
    const testDir = run.testDir('session-browser');
    const cliHomeDir = join(testDir, 'cli-home');
    const env = { ...process.env, EXPO_PUBLIC_DEBUG: '1', EXPO_OFFLINE: '1', HAPPIER_E2E_UI_WEB_MODE: 'metro',
        EXPO_PUBLIC_HAPPY_STORAGE_SCOPE: `browser-${run.runId}` };
    test.setTimeout(resolveUiWebBeforeAllTimeoutMs(env) + 240_000);
    await mkdir(cliHomeDir, { recursive: true });
    const diagnostics = collectBrowserDiagnostics({ page });
    let daemon: Awaited<ReturnType<typeof authenticateAndStartDaemon>> | undefined;
    let ui: Awaited<ReturnType<typeof startUiWeb>> | undefined;
    const events = new Set<string>();
    const site = createServer((request, response) => {
        if (request.url?.startsWith('/event?')) {
            events.add(decodeURIComponent(request.url.slice(7)));
            response.writeHead(204).end();
            return;
        }
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        if (request.url === '/linked') {
            response.end(`<title>Linked page</title>
                <a style="position:fixed;inset:0 50% 0 0" href="/child" target="_blank">Open link</a>
                <button style="position:fixed;left:55%;top:30%;width:40%;height:40%" onclick="window.open('/popup')">Open popup</button>`);
            return;
        }
        if (request.url === '/child' || request.url === '/popup') {
            response.end(`<title>${request.url === '/child' ? 'New link' : 'Popup'}</title>
                <body style="background:rgb(32,64,160)">
                <input autofocus id="field" style="position:fixed;left:0;top:0;width:50%;height:50%">
                <button style="position:fixed;left:5%;top:55%;width:40%;height:40%" onclick="document.title='Value ['+document.getElementById('field').value+']'">Check</button>
                <button style="position:fixed;left:55%;top:30%;width:40%;height:40%" onclick="window.close()">Close</button>`);
            return;
        }
        response.end(`<title>Remote fixture</title>
            <style>body{font:18px system-ui;margin:0}input,#list,#select{position:fixed;left:10%;width:45%;height:10%;font:inherit}
            #list{top:45%;overflow:auto;background:#eee}#select{top:70%;white-space:nowrap}</style>
            <input style="top:20%" aria-label="Field" onkeydown="if(event.key==='Enter') report('submit '+this.value)">
            <button style="position:fixed;left:68%;top:18%;width:14%;height:14%" onclick="document.title='Clicked fixture'">OK</button>
            <button style="position:fixed;left:68%;top:43%;width:14%;height:14%" onclick="dialogs()">Dialogs</button>
            <a href="/linked" style="position:fixed;left:68%;top:68%;width:14%;height:14%">Follow link</a>
            <div id="list" onscroll="report('scroll')"><div style="height:2000px">Scroll here</div></div>
            <div id="select">Select this text</div>
            <input type="range" value="0" oninput="if(+this.value>60) report('dragged')" style="top:85%">
            <script>
            function report(value){fetch('/event?'+encodeURIComponent(value))}
            let result;
            function dialogs(){
                if(result){ document.body.style.background='rgb(0,128,128)'; return report('preserved '+result); }
                alert('Remote alert');
                const confirmed=confirm('Remote confirmation');
                result=confirmed+' '+prompt('Remote prompt','default value');
                report('answered '+result);
            }
            onresize=()=>report(innerWidth+'x'+innerHeight);onresize();
            document.onselectionchange=()=>{if(String(getSelection()).length>2) report('selected')};
            </script>`);
    });
    const server = await startServerLight({ testDir, dbProvider: 'sqlite', extraEnv: {
        HAPPIER_E2E_PROVIDER_USE_SERVER_SOURCE_ENTRYPOINT: '1',
        HAPPIER_BUILD_FEATURES_DENY: 'sharing.contentKeys,providers.claude.unifiedTerminal',
        HAPPIER_FEATURE_AUTH_LOGIN__KEY_CHALLENGE_ENABLED: '1',
    } });
    try {
        site.listen(0, '127.0.0.1');
        await once(site, 'listening');
        const address = site.address();
        if (!address || typeof address === 'string') throw new Error('Local browser fixture unavailable');
        ui = await startUiWeb({ testDir, env: { ...env, EXPO_PUBLIC_HAPPY_SERVER_URL: server.baseUrl } });
        const uiBaseUrl = normalizeLoopbackBaseUrl(ui.baseUrl);
        daemon = await authenticateAndStartDaemon({ page, testDir, cliHomeDir, serverUrl: server.baseUrl, uiBaseUrl,
            extraEnv: { HOME: cliHomeDir, HAPPIER_MACHINE_RPC_WORKING_DIRECTORY: testDir,
                HAPPIER_E2E_PROVIDER_USE_CLI_SOURCE_ENTRYPOINT: '1', HAPPIER_CLAUDE_PATH: fakeClaudeFixturePath(),
                HAPPIER_E2E_FAKE_CLAUDE_LOG: join(testDir, 'fake-claude.jsonl') } });
        const sessionId = await spawnSessionFromDaemon({ daemon, directory: testDir, agent: 'claude' });
        await gotoDomContentLoadedWithRetries(page, `${uiBaseUrl}/session/workbench?happier_hmr=0`, 120_000);
        const entry = page.getByTestId('workbench.open-browser');
        await expect(entry).toBeVisible({ timeout: 60_000 });
        await expect(entry).toHaveAccessibleName('Browser');
        const chat = page.getByRole('button', { name: 'View full conversation' });
        const [chatBox, browserBox] = await Promise.all([chat.boundingBox(), entry.boundingBox()]);
        expect(chatBox && browserBox && chatBox.x + chatBox.width <= browserBox.x && Math.abs(chatBox.y - browserBox.y) < 2).toBe(true);
        await entry.hover();
        // First use loads the tooltip's Metro chunk.
        await expect(page.getByTestId('workbench.open-browser-tooltip')).toBeVisible({ timeout: 30_000 });
        await page.getByTestId('workbench.footer').screenshot({ path: join(testDir, 'workbench-browser.png') });
        await entry.click();
        await expect.poll(() => new URL(page.url()).pathname).toBe(`/session/${sessionId}/browser`);
        const control = (id: string) => page.getByTestId(`session-browser:${id}`);
        const confirm = page.getByTestId('web-modal-confirm');
        await control('join-shared').click();
        await page.getByTestId('web-modal-cancel').click();
        await expect(control('open')).toBeEnabled();
        await expect(control('frame')).toHaveCount(0);
        await control('join-shared').click();
        await confirm.click();
        await expect(control('frame')).toBeVisible({ timeout: 30_000 });
        await expect(control('takeover')).toBeVisible();
        await control('address').fill(`http://127.0.0.1:${address.port}/`);
        await control('go').click();
        const tab = page.locator('[data-testid^="session-browser:tab:"]');
        await expect(tab).toHaveAccessibleName('Remote fixture', { timeout: 30_000 });
        const frame = control('frame');
        await expect(frame).toBeEnabled();
        const bounds = await frame.boundingBox();
        if (!bounds) throw new Error('Remote frame is not laid out');
        await frame.click({ position: { x: bounds.width * 0.75, y: bounds.height * 0.25 } });
        await expect(tab).toHaveAccessibleName('Clicked fixture', { timeout: 30_000 });
        await expect(control('takeover')).toHaveCount(0);
        await expect(control('insert')).toHaveCount(0);
        const at = (x: number, y: number) => ({ x: bounds.x + bounds.width * x, y: bounds.y + bounds.height * y });
        const expectRemote = (event: string) => expect.poll(() => [...events]).toContain(event);
        await expectRemote(`${Math.round(bounds.width)}x${Math.round(bounds.height)}`);
        await frame.click({ position: { x: bounds.width * 0.14, y: bounds.height * 0.25 } });
        await page.keyboard.type('fast123');
        await page.keyboard.press('Backspace');
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Input.imeSetComposition', { text: 'zhong', selectionStart: 5, selectionEnd: 5 });
        await cdp.send('Input.insertText', { text: '中文' });
        await page.evaluate(() => {
            const clipboardData = new DataTransfer();
            clipboardData.setData('text/plain', '粘贴');
            document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
        });
        await page.keyboard.press('Enter');
        await expectRemote('submit fast12中文粘贴');
        await test.step('answer site dialogs and regain manual control without reloading the remote page', async () => {
            const trigger = () => frame.click({ position: { x: bounds.width * 0.75, y: bounds.height * 0.5 } });
            const answer = async (id: 'dialog-accept' | 'dialog-cancel') => {
                await expect(control(id)).toBeEnabled();
                await control(id).click();
            };
            await trigger();
            await expect(control('dialog-origin')).toHaveText(`http://127.0.0.1:${address.port}`);
            await expect(control('dialog-message')).toHaveText('Remote alert');
            await expect(frame).toHaveAttribute('aria-disabled', 'true');
            await answer('dialog-accept');
            await expect(control('dialog-message')).toHaveText('Remote confirmation');
            await answer('dialog-cancel');
            await expect(control('dialog-message')).toHaveText('Remote prompt');
            await expect(control('dialog-input')).toHaveValue('default value');
            await control('dialog-input').fill('custom answer');
            await answer('dialog-accept');
            await expectRemote('answered false custom answer');
            await expect(control('dialog-message')).toHaveCount(0);
            await expect(frame).toBeEnabled();
            await control('menu').click();
            await control('handoff').click();
            await confirm.click();
            await expect(control('takeover')).toBeVisible();
            await control('menu').click();
            await expect(control('recover')).toBeEnabled();
            await control('recover').click();
            await expect(control('takeover')).toHaveCount(0);
            await expect(frame).toBeEnabled();
            await trigger();
            await expectRemote('preserved false custom answer');
            await expect.poll(() => frame.locator('canvas').evaluate(element => {
                const canvas = element as HTMLCanvasElement;
                const [r, g, b, a] = canvas.getContext('2d')!.getImageData(20, 20, 1, 1).data;
                return canvas.width === Math.round(canvas.getBoundingClientRect().width) &&
                    canvas.height === Math.round(canvas.getBoundingClientRect().height) && a === 255 && r! < 10 && Math.abs(g! - 128) < 8 && Math.abs(b! - 128) < 8;
            })).toBe(true);
        });
        const list = at(0.15, 0.5);
        await page.mouse.move(list.x, list.y);
        await page.mouse.wheel(0, 180);
        await expectRemote('scroll');
        const from = at(0.101, 0.71);
        await page.mouse.move(from.x, from.y);
        await page.mouse.down();
        await page.mouse.move(at(0.36, 0.71).x, from.y, { steps: 5 });
        await page.mouse.up();
        await expectRemote('selected');
        await page.screenshot({ path: join(testDir, 'browser-desktop.png') });
        await page.setViewportSize({ width: 390, height: 800 });
        await expect.poll(async () => {
            const rect = await frame.boundingBox();
            return rect && rect.width <= 390 && rect.height > 400 && events.has(`${Math.round(rect.width)}x${Math.round(rect.height)}`);
        }).toBe(true);
        const narrow = await frame.boundingBox();
        if (!narrow) throw new Error('No mobile frame');
        await expect.poll(() => frame.locator('canvas').evaluate(el => (el as HTMLCanvasElement).width)).toBe(Math.round(narrow.width));
        await page.screenshot({ path: join(testDir, 'browser-narrow.png') });
        const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', x: number, y: number) => cdp.send('Input.dispatchTouchEvent', {
            type, touchPoints: type === 'touchEnd' ? [] : [{ x: narrow.x + x * narrow.width, y: narrow.y + y * narrow.height }],
        });
        await touch('touchStart', 0.23, 0.25);
        await touch('touchEnd', 0.23, 0.25);
        await expect(frame.locator('textarea')).toBeFocused();
        await page.keyboard.press('Control+a');
        await page.keyboard.insertText('触屏');
        await page.keyboard.press('Enter');
        await expectRemote('submit 触屏');
        await touch('touchStart', 0.13, 0.9);
        await touch('touchMove', 0.3, 0.9);
        await touch('touchMove', 0.49, 0.9);
        await touch('touchEnd', 0.49, 0.9);
        await expectRemote('dragged');
        await control('menu').click();
        await control('share-view').click();
        await confirm.click();
        await expect(control('address')).not.toBeEditable();
        await control('takeover').click();
        await expect(control('address')).toBeEditable();
        await page.setViewportSize({ width: 1600, height: 1000 });
        await gotoDomContentLoadedWithRetries(page, `${uiBaseUrl}/session/${sessionId}?right=browser&happier_hmr=0`, 120_000);
        await control('open').click();
        await expect(control('fullscreen')).toBeVisible();
        await expect(tab).toHaveAccessibleName('Clicked fixture');
        await expect(control('takeover')).toHaveCount(0);
        await expect.poll(async () => {
            const rect = await frame.boundingBox();
            return rect && rect.width < 1000 && rect.height > 400 && events.has(`${Math.round(rect.width)}x${Math.round(rect.height)}`);
        }).toBe(true);
        await expect.poll(() => frame.locator('canvas').evaluate(element => {
            const canvas = element as HTMLCanvasElement;
            return canvas.width === Math.round(canvas.getBoundingClientRect().width) && canvas.getContext('2d')?.getImageData(0, 0, 1, 1).data[3] === 255;
        })).toBe(true);
        await page.screenshot({ path: join(testDir, 'browser-panel.png') });
        await control('add').click();
        await expect(tab).toHaveCount(2);
        await page.locator('[data-testid^="session-browser:close:"]').last().click();
        await expect(tab).toHaveCount(1);
        await expect(tab).toHaveAccessibleName('Clicked fixture');
        await test.step('follow a link, show new tabs and return when the page closes itself', async () => {
            const clickRemote = async (x: number, y: number) => {
                await expect(frame).toHaveAttribute('aria-disabled', 'false');
                const box = await frame.boundingBox();
                if (!box) throw new Error('Remote page is not visible');
                await frame.click({ position: { x: x * box.width, y: y * box.height } });
            };
            const selected = async (path: string, title: string) => {
                await expect(control('address')).toHaveValue(`http://127.0.0.1:${address.port}${path}`, { timeout: 30_000 });
                await expect(page.locator('[data-testid^="session-browser:tab:"][aria-selected="true"]')).toHaveAccessibleName(title);
                await expect(frame).toHaveAttribute('aria-disabled', 'false');
            };
            await clickRemote(0.75, 0.75);
            await selected('/linked', 'Linked page');
            await expect(tab).toHaveCount(1);
            for (const [path, title, x] of [['/child', 'New link', 0.25], ['/popup', 'Popup', 0.75]] as const) {
                await control('address').fill('unsent draft');
                await clickRemote(x, 0.5);
                await page.keyboard.insertText('old-input');
                await selected(path, title);
                await expect(tab).toHaveCount(2);
                await expect.poll(() => frame.locator('canvas').evaluate(element => {
                    const canvas = element as HTMLCanvasElement;
                    const pixel = canvas.getContext('2d')!.getImageData(canvas.width - 2, canvas.height - 2, 1, 1).data;
                    return pixel[2]! > 140 && pixel[0]! < 60;
                })).toBe(true);
                if (path === '/child') {
                    await tab.first().click();
                    await selected('/linked', 'Linked page');
                    await tab.last().click();
                    await selected(path, title);
                }
                await clickRemote(0.25, 0.25);
                await page.keyboard.insertText('fresh');
                await clickRemote(0.25, 0.75);
                await selected(path, 'Value [fresh]');
                await clickRemote(0.75, 0.5);
                await selected('/linked', 'Linked page');
                await expect(tab).toHaveCount(1);
            }
        });
        await control('menu').click();
        await control('handoff').click();
        await confirm.click();
        await expect(control('takeover')).toBeVisible();
        await control('takeover').click();
        await expect(control('takeover')).toHaveCount(0);
        await control('menu').click();
        await control('stop').click();
        await confirm.click();
        await expect(control('open')).toBeEnabled();
        await expect(control('frame')).toHaveCount(0);
    } catch (error) {
        throw appendBrowserDiagnostics(error, diagnostics());
    } finally {
        site.close();
        await Promise.all([daemon?.stop(), ui?.stop()]).finally(() => server.stop());
    }
});
