import { test, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { createRunDirs } from '../../src/testkit/runDir';
import { createTestAuthMtls } from '../../src/testkit/auth';
import { patchPlainAccountSettingsV2 } from '../../src/testkit/accountSettings';
import { fetchJson } from '../../src/testkit/http';
import { startServerLight, type StartedServer } from '../../src/testkit/process/serverLight';
import { startUiWeb, resolveUiWebBeforeAllTimeoutMs, type StartedUiWeb } from '../../src/testkit/process/uiWeb';
import { createMachineBoundSessionScopedSocketCollector } from '../../src/testkit/sessionSocketBinding';
import { createMachineScopedSocketCollector, type SocketCollector } from '../../src/testkit/socketClient';
import { waitFor } from '../../src/testkit/timing';
import { fetchSessionV2 } from '../../src/testkit/sessions';
import { startForwardedHeaderProxy } from '../../src/testkit/uiE2e/forwardedHeaderProxy';
import { gotoDomContentLoadedWithRetries, normalizeLoopbackBaseUrl } from '../../src/testkit/uiE2e/pageNavigation';
import { waitForInitialAppUi } from '../../src/testkit/uiE2e/waitForInitialAppUi';
import { appendBrowserDiagnostics, collectBrowserDiagnostics } from '../../src/testkit/uiE2e/browserDiagnostics';

const run = createRunDirs({ runLabel: 'ui-e2e' });
const identity = { email: 'workbench@example.com', issuer: 'CN=Example Root CA', fingerprint: 'sha256:workbench' };

test.use({
    viewport: { width: 1600, height: 1100 },
    launchOptions: process.env.HAPPIER_E2E_CHROMIUM_EXECUTABLE_PATH
        ? { executablePath: process.env.HAPPIER_E2E_CHROMIUM_EXECUTABLE_PATH }
        : {},
});

test.describe('session workbench in the real app', () => {
    const suiteDir = run.testDir('session-workbench');
    const collectors: SocketCollector[] = [];
    const sessionIds: string[] = [];
    const machineIds = [`workbench-a-${randomUUID()}`, `workbench-b-${randomUUID()}`];
    const longTitle = `Workbench session 4 — ${'Review changes across all connected workspaces '.repeat(3)}(fork 2)`;
    let token = '';
    let removedSessionId: string | null = null;
    let server: StartedServer | null = null;
    let ui: StartedUiWeb | null = null;
    let stopProxy: (() => Promise<void>) | null = null;
    let baseUrl = '';

    test.beforeAll(async () => {
        const env = { ...process.env, EXPO_PUBLIC_DEBUG: '1', HAPPIER_E2E_UI_WEB_MODE: 'metro', EXPO_OFFLINE: '1',
            HAPPIER_E2E_UI_WEB_EXPORT_FALLBACK_TO_METRO: '0', EXPO_PUBLIC_HAPPY_STORAGE_SCOPE: `workbench-${run.runId}` };
        test.setTimeout(resolveUiWebBeforeAllTimeoutMs(env));
        await mkdir(suiteDir, { recursive: true });
        server = await startServerLight({ testDir: suiteDir, dbProvider: 'sqlite', extraEnv: {
            HAPPIER_E2E_PROVIDER_USE_SERVER_SOURCE_ENTRYPOINT: '1',
            HAPPIER_BUILD_FEATURES_DENY: 'sharing.contentKeys',
            HAPPIER_FEATURE_AUTH_LOGIN__KEY_CHALLENGE_ENABLED: '0',
            AUTH_ANONYMOUS_SIGNUP_ENABLED: '0', AUTH_SIGNUP_PROVIDERS: '',
            HAPPIER_FEATURE_E2EE__KEYLESS_ACCOUNTS_ENABLED: '1',
            HAPPIER_FEATURE_ENCRYPTION__STORAGE_POLICY: 'optional',
            HAPPIER_FEATURE_ENCRYPTION__DEFAULT_ACCOUNT_MODE: 'plain',
            HAPPIER_FEATURE_AUTH_MTLS__ENABLED: '1',
            HAPPIER_FEATURE_AUTH_MTLS__MODE: 'forwarded',
            HAPPIER_FEATURE_AUTH_MTLS__TRUST_FORWARDED_HEADERS: '1',
            HAPPIER_FEATURE_AUTH_MTLS__AUTO_PROVISION: '1',
            HAPPIER_FEATURE_AUTH_MTLS__IDENTITY_SOURCE: 'san_email',
            HAPPIER_FEATURE_AUTH_MTLS__ALLOWED_EMAIL_DOMAINS: 'example.com',
            HAPPIER_FEATURE_AUTH_MTLS__ALLOWED_ISSUERS: identity.issuer,
            HAPPIER_FEATURE_AUTH_MTLS__FORWARDED_EMAIL_HEADER: 'x-happier-client-cert-email',
            HAPPIER_FEATURE_AUTH_MTLS__FORWARDED_ISSUER_HEADER: 'x-happier-client-cert-issuer',
            HAPPIER_FEATURE_AUTH_MTLS__FORWARDED_FINGERPRINT_HEADER: 'x-happier-client-cert-sha256',
            HAPPIER_FEATURE_AUTH_UI__AUTO_REDIRECT_ENABLED: '1',
            HAPPIER_FEATURE_AUTH_UI__AUTO_REDIRECT_PROVIDER_ID: 'mtls',
        } });
        const proxy = await startForwardedHeaderProxy({ targetBaseUrl: server.baseUrl, identityHeaders: {
            'x-happier-client-cert-email': identity.email,
            'x-happier-client-cert-issuer': identity.issuer,
            'x-happier-client-cert-sha256': identity.fingerprint,
        } });
        stopProxy = proxy.stop;
        const auth = await createTestAuthMtls(server.baseUrl, identity);
        token = auth.token;
        for (let index = 0; index < 4; index += 1) {
            const tag = `workbench-${randomUUID()}`;
            const created = await fetchJson<{ session?: { id?: string } }>(`${server.baseUrl}/v1/sessions`, {
                method: 'POST', headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ tag, metadata: JSON.stringify({ v: 1, name: `Workbench session ${index + 1}`,
                    path: `/tmp/workbench-project-${index % 2}`, machineId: machineIds[index % 2], flavor: 'claude',
                    ...(index % 2 === 0 ? { sessionWorkStateV1: { v: 1, backendId: 'claude', updatedAt: Date.now(), items: [
                        { id: 'test', title: 'Verify output', origin: 'vendor', kind: 'task', status: 'complete', updatedAt: Date.now() },
                    ] } } : {}),
                    ...(index === 3 ? { supervisionSessionV1: true, homeDir: '/tmp', name: longTitle } : {}) }),
                    agentState: null, dataEncryptionKey: null, encryptionMode: 'plain' }), timeoutMs: 20_000,
            });
            expect(created.status).toBe(200);
            const sessionId = created.data.session?.id;
            if (!sessionId) throw new Error('Test session was not created');
            sessionIds.push(sessionId);
            const localId = `result-${randomUUID()}`;
            const result = await fetchJson(`${server.baseUrl}/v2/sessions/${sessionId}/messages`, {
                method: 'POST', headers: { Authorization: `Bearer ${auth.token}`, 'Content-Type': 'application/json', 'Idempotency-Key': localId },
                body: JSON.stringify({ localId, content: { t: 'plain', v: { role: 'agent', content: { type: 'output', data: {
                    type: 'assistant', uuid: randomUUID(), message: { content: [{ type: 'text', text: `Latest result for session ${index + 1}.\n` + 'Verified implementation details.\n'.repeat(45) }] },
                } } } } }), timeoutMs: 20_000,
            });
            expect(result.status).toBe(200);
            const { socket } = await createMachineBoundSessionScopedSocketCollector({ baseUrl: server.baseUrl, token: auth.token, sessionId, machineId: machineIds[index % 2] });
            collectors.push(socket);
            socket.connect();
            await waitFor(async () => socket.isConnected(), { timeoutMs: 20_000, context: 'connect workbench fixture publisher' });
            socket.emit('session-alive', { sid: sessionId, time: Date.now(), thinking: false });
            await waitFor(async () => (await fetchSessionV2(server!.baseUrl, auth.token, sessionId)).active === true,
                { timeoutMs: 20_000, context: 'persist workbench fixture activity' });
        }
        ui = await startUiWeb({ testDir: suiteDir, env: { ...env, EXPO_PUBLIC_HAPPY_SERVER_URL: proxy.baseUrl } });
        baseUrl = normalizeLoopbackBaseUrl(ui.baseUrl);
    });

    test.afterAll(async () => {
        test.setTimeout(120_000);
        for (const collector of collectors) collector.close();
        await ui?.stop();
        await stopProxy?.();
        await server?.stop();
    });

    test('requires human confirmation before a rule is added to supervision settings', async ({ page }) => {
        test.setTimeout(240_000);
        const diagnostics = collectBrowserDiagnostics({ page });
        try {
            await gotoDomContentLoadedWithRetries(page, baseUrl, 180_000);
            await waitForInitialAppUi({ page, timeoutMs: 120_000 });
            await gotoDomContentLoadedWithRetries(page, `${baseUrl}/settings/supervision?happier_hmr=0`, 120_000);
            const add = page.getByTestId('experience-new');
            await expect(add).toBeVisible({ timeout: 60_000 });
            const mode = page.getByTestId('experience-mode');
            const initialMode = await mode.innerText();
            await mode.click();
            await page.getByTestId('experience-mode-rules').click();
            await expect(page.getByTestId('web-modal-confirm')).toBeEnabled();
            await page.getByTestId('web-modal-cancel').click();
            await expect(mode).toHaveText(initialMode, { useInnerText: true });
            await page.getByTestId('experience-limit').click();
            const limit = page.getByTestId('experience-limit-input');
            await limit.fill('0');
            await expect(page.getByTestId('experience-limit-save')).toBeDisabled();
            await limit.fill('3');
            await expect(page.getByTestId('experience-limit-save')).toBeEnabled();
            await page.getByTestId('experience-limit-save').click();
            await page.getByTestId('web-modal-confirm').click();
            await expect(page.getByTestId('experience-limit')).toContainText('3');
            await add.click();
            const save = page.getByTestId('experience-save');
            await page.getByTestId('experience-title').fill('Component reuse');
            await page.getByTestId('experience-condition').fill('Choosing a date picker');
            await page.getByTestId('experience-guidance').fill('Prefer the existing component');
            await expect(save).toBeEnabled();
            await save.click();
            await page.getByTestId('web-modal-cancel').click();
            await expect(page.getByTestId('experience-guidance')).toHaveValue('Prefer the existing component');
            await expect(save).toBeEnabled();
            await save.click();
            const confirm = page.getByTestId('web-modal-confirm');
            await expect(confirm).toBeEnabled();
            await confirm.click();
            await expect(page.getByTestId('experience-selected')).toContainText('Component reuse');
            await page.getByTestId('experience-edit').click();
            const guidance = page.getByTestId('experience-guidance');
            await expect(guidance).toHaveValue('Prefer the existing component');
            await guidance.fill('Review the available components');
            await save.click();
            await expect(confirm).toBeEnabled();
            await confirm.click();
            await page.getByTestId('experience-restore').click();
            await page.getByTestId('experience-choice-1').click();
            await expect(guidance).toHaveValue('Prefer the existing component');
            await save.click();
            await expect(confirm).toBeEnabled();
            await confirm.click();
            await expect(page.getByTestId('experience-selected')).toContainText('Prefer the existing component');
        } catch (error) {
            throw appendBrowserDiagnostics(error, diagnostics());
        }
    });

    test('reviews scoped projects separately from checklist progress and drills into the right sessions', async ({ page }) => {
        test.setTimeout(240_000);
        await page.setViewportSize({ width: 390, height: 844 });
        await gotoDomContentLoadedWithRetries(page, baseUrl, 180_000);
        await waitForInitialAppUi({ page, timeoutMs: 120_000 });
        await gotoDomContentLoadedWithRetries(page, `${baseUrl}/session/workbench?happier_hmr=0`, 120_000);
        await expect(page.getByTestId('session-workbench')).toBeVisible({ timeout: 60_000 });
        await page.getByTestId('workbench.projects').click({ timeout: 10_000 });
        const groups = page.getByTestId('workbench.project');
        await expect(groups).toHaveCount(2, { timeout: 30_000 });
        const complete = groups.filter({ hasText: 'workbench-project-0' });
        await expect(complete).toContainText('100%');
        await expect(complete).toContainText('2/2');
        await expect(groups.filter({ hasText: 'workbench-project-1' })).toContainText('1/1', { timeout: 10_000 });
        const review = complete.getByTestId('project-review');
        await review.click();
        await page.getByTestId('web-modal-cancel').click();
        await review.click();
        await page.getByTestId('web-modal-confirm').click();
        await expect(complete.getByTestId('project-reopen')).toBeVisible();
        await page.screenshot({ path: join(suiteDir, 'project-review.png') });
        await page.reload();
        await page.getByTestId('workbench.projects').click({ timeout: 60_000 });
        await complete.getByTestId('project-reopen').click();
        await page.getByTestId('web-modal-confirm').click();
        await expect(review).toBeVisible();
        await complete.getByTestId('project-open').click();
        await expect(page.getByTestId('workbench.clear-project')).toContainText('workbench-project-0');
        await expect(page.locator('[data-testid^="workbench.card."]')).toHaveCount(2);
    });

    test('keeps a narrow workbench readable and preserves its draft after full chat', async ({ page }) => {
        test.setTimeout(180_000);
        await page.setViewportSize({ width: 390, height: 844 });
        await gotoDomContentLoadedWithRetries(page, baseUrl, 180_000);
        await waitForInitialAppUi({ page, timeoutMs: 120_000 });
        await gotoDomContentLoadedWithRetries(page, `${baseUrl}/session/workbench?happier_hmr=0`, 120_000);
        const workbench = page.getByTestId('session-workbench');
        await expect(workbench).toBeVisible({ timeout: 60_000 });
        await expect(page.getByTestId('workbench.columns.3')).toHaveCount(0);
        const cards = page.locator('[data-testid^="workbench.card."]');
        const first = cards.first();
        await expect(first).toBeVisible({ timeout: 30_000 });
        await page.getByTestId('workbench.filter.advice').click();
        await expect(page.getByTestId('workbench.filtered-empty')).toBeVisible();
        await page.getByTestId('workbench.filter.supervised').click();
        await expect(cards).toHaveCount(0);
        await page.getByTestId('workbench.filter.history').click();
        await expect(cards).toHaveCount(0);
        await page.getByTestId('workbench.filter.pending').click();
        await expect(cards).toHaveCount(0);
        await expect(page.getByTestId('workbench.filtered-empty')).toBeVisible();
        await page.getByTestId('workbench.filter.all').click();
        await expect(first).toBeVisible();
        // This fixture uses a plain account. Remote browser access requires E2EE.
        await expect(first.getByTestId('workbench.open-browser')).toHaveCount(0);
        // Keep the first position visible while changing which session occupies it.
        await expect(first.locator('textarea')).toBeEditable();
        const key = await first.getAttribute('data-testid');
        if (!key) throw new Error('Narrow workbench card has no stable key');
        const card = page.getByTestId(key);
        const otherProject = cards.nth(1);
        const otherKey = await otherProject.getAttribute('data-testid');
        if (!otherKey) throw new Error('Second workbench card has no stable key');
        // Keep only index zero visible. Filtering moves a mounted, previously offscreen
        // session into that same index without a new set of viewable indices.
        await page.setViewportSize({ width: 390, height: 680 });
        await expect(otherProject.locator('textarea')).not.toBeEditable();
        await otherProject.getByTestId('workbench.filter-project').dispatchEvent('click');
        await expect(page.getByTestId('workbench.clear-project')).toBeVisible();
        await expect(page.getByTestId('workbench.filter.all')).toHaveText(/2$/);
        await expect(card).toHaveCount(0);
        const filteredCard = page.getByTestId(otherKey);
        await filteredCard.scrollIntoViewIfNeeded();
        await expect(filteredCard.locator('textarea')).toBeEditable();
        await page.getByTestId('workbench.clear-project').click();
        await expect(page.getByTestId('workbench.filter.all')).toHaveText(/4$/);
        // Recycled DOM order need not match visual order. Edit the original session by key.
        await card.scrollIntoViewIfNeeded();
        await expect(card.locator('textarea')).toBeEditable();
        const draft = 'Narrow workbench draft\nSecond line\nThird\nFourth\nFifth';
        await card.locator('textarea').fill(draft);
        await page.keyboard.press('Tab');
        await expect(card.getByTestId('session-composer-send')).toBeFocused();
        await page.keyboard.press('Tab');
        await expect(card.getByRole('button', { name: 'View full conversation' })).toBeFocused();
        // The first keyboard focus loads the tooltip's Metro chunk.
        const tooltip = page.getByTestId('workbench.full-chat-tooltip');
        await expect(tooltip).toBeVisible({ timeout: 30_000 });
        await page.keyboard.press('Shift+Tab');
        await expect(tooltip).toHaveCount(0);
        await page.keyboard.press('Tab');
        await expect(tooltip).toBeVisible();
        await page.setViewportSize({ width: 430, height: 844 });
        await expect(card.locator('textarea')).toHaveValue(draft);
        const cardBox = await card.boundingBox();
        const viewport = page.viewportSize();
        expect(cardBox && viewport && cardBox.x >= 0 && cardBox.x + cardBox.width <= viewport.width + 1).toBe(true);
        await card.getByRole('button', { name: 'View full conversation' }).click();
        await expect(page).toHaveURL(new RegExp(`/session/${key.slice(key.lastIndexOf(':') + 1)}`));
        await page.goBack();
        await expect(workbench).toBeVisible({ timeout: 60_000 });
        await expect(card.locator('textarea')).toHaveValue(draft);
        await expect(page.locator('[data-testid^="session-cockpit-tabbar-"]:visible')).toHaveCount(0);
        await card.getByRole('button', { name: 'View full conversation' }).click({ trial: true });
        await page.screenshot({ path: join(suiteDir, 'workbench-narrow.png'), fullPage: false });
        await page.getByTestId('workbench.back').click({ timeout: 5_000 });
        await expect(page.getByTestId('session-list-open-workbench')).toBeVisible();
        await page.getByTestId('session-list-open-workbench').click();
        await expect(workbench).toBeVisible();
        await expect(card.locator('textarea')).toHaveValue(draft);
        // The remaining cases share this account. Leave its server-backed draft empty.
        await card.locator('textarea').clear();
        await expect(card.locator('textarea')).toHaveValue('');
    });

    test('keeps both location filters on the second line and reveals full card details by keyboard', async ({ browser }) => {
        test.setTimeout(240_000);
        const page = await browser.newPage({ locale: 'zh-CN', colorScheme: 'dark', viewport: { width: 1600, height: 1100 } });
        const diagnostics = collectBrowserDiagnostics({ page });
        try {
            await gotoDomContentLoadedWithRetries(page, baseUrl, 180_000);
            await waitForInitialAppUi({ page, timeoutMs: 120_000 });
            await page.getByTestId('session-list-open-workbench').click();
            const card = page.locator(`[data-testid^="workbench.card."][data-testid$=":${sessionIds[3]}"]`);
            const machine = card.getByTestId('workbench.filter-machine');
            const project = card.getByTestId('workbench.filter-project');
            await expect(project).toBeVisible({ timeout: 60_000 });
            await expect(project).toHaveText('~/workbench-project-1');
            await expect(project).toHaveAccessibleName(/\/tmp\/workbench-project-1/);
            for (const [width, columns] of [[1600, 3], [1600, 2], [390, 1]]) {
                await page.setViewportSize({ width, height: 1100 });
                if (columns === 2) await page.getByTestId('workbench.columns.2').click();
                // A column-count change remounts the virtualized list. Reacquire the card after layout.
                if (columns === 1) await expect(page.getByTestId('workbench.columns.2')).toHaveCount(0);
                await project.click({ trial: true });
                await expect.poll(async () => {
                    const [box, host, folder] = await Promise.all([card.boundingBox(), machine.boundingBox(), project.boundingBox()]);
                    return !!box && !!host && !!folder && host.x >= box.x && host.x + host.width <= folder.x
                        && folder.x + folder.width <= box.x + box.width && Math.abs(host.y - folder.y) < 2;
                }, { message: `Both filters fit side by side at ${width} with ${columns} columns` }).toBe(true);
                const footer = card.getByTestId('workbench.footer');
                const field = footer.locator('textarea');
                const shortcut = footer.getByRole('button', { name: '查看完整聊天' });
                const [frame, row, text, chat] = await Promise.all([card.boundingBox(), footer.boundingBox(), field.boundingBox(), shortcut.boundingBox()]);
                if (!frame || !row || !text || !chat) throw new Error('Missing card or input row');
                expect(row.height).toBeLessThanOrEqual(66);
                expect(text.x + text.width).toBeLessThan(chat.x);
                expect(chat.x + chat.width).toBeLessThanOrEqual(frame.x + frame.width);
                expect(Math.abs(text.y + text.height / 2 - chat.y - chat.height / 2)).toBeLessThan(3);
                await page.screenshot({ path: join(suiteDir, `workbench-header-${columns}.png`) });
                if (columns === 3) {
                    const inputs = page.locator('[data-testid^="workbench.card."] textarea');
                    await inputs.nth(1).fill('继续检查，完成后告诉我结果。');
                    await inputs.nth(2).fill('请把本次变更整理成三点：\n改了什么、验证了什么，\n以及还需要我确认哪些事项。');
                    await page.screenshot({ path: join(suiteDir, 'workbench-composer.png') });
                    await inputs.nth(2).clear();
                    await inputs.nth(1).clear();
                    await inputs.nth(1).blur();
                }
                if (columns === 1) await card.getByTestId('workbench.header').screenshot({ path: join(suiteDir, 'workbench-header-narrow.png') });
            }
            const details = card.getByTestId('workbench.header-details');
            await details.focus();
            await page.keyboard.press('Enter');
            const dialog = page.getByRole('dialog');
            await expect(dialog).toContainText(longTitle);
            await expect(dialog).toContainText(machineIds[1]);
            await expect(dialog).toContainText('/tmp/workbench-project-1');
            await page.getByTestId('workbench.details-close').click();
            await machine.click();
            await expect(page.getByTestId('workbench.clear-machine')).toBeVisible();
            await expect(page.getByTestId('workbench.filter.all')).toHaveText(/2$/);

            // Use an owned, stopped target to exercise the longer action and the real batch selector.
            if (!server) throw new Error('Missing workbench Relay');
            const relay = server.baseUrl;
            const id = sessionIds[1];
            const host = createMachineScopedSocketCollector(relay, token, machineIds[1]);
            try {
                host.connect();
                await waitFor(async () => host.isConnected(), { timeoutMs: 20_000, context: 'connect the target machine' });
                host.emit('machine-alive', { machineId: machineIds[1], time: Date.now() });
                const localId = `ready-${randomUUID()}`;
                const ready = await fetchJson(`${relay}/v2/sessions/${id}/messages`, {
                    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Idempotency-Key': localId },
                    body: JSON.stringify({ localId, content: { t: 'plain', v: { role: 'agent', content: {
                        type: 'event', id: localId, data: { type: 'ready' },
                    } } } }), timeoutMs: 20_000,
                });
                expect(ready.status).toBe(200);
                collectors[1].emit('session-end', { sid: id, time: Date.now() });
                await page.getByTestId('workbench.filter.history').click();
                const resume = page.getByTestId(`workbench-resume-prepare-${id}`);
                const select = page.getByTestId(`session-list-selection-checkbox-${id}`);
                await expect(resume).toBeEnabled({ timeout: 20_000 });
                await expect(select).toBeVisible();
                const [left, right] = await Promise.all([select.boundingBox(), resume.boundingBox()]);
                expect(left && right && left.x + left.width < right.x && left.y < right.y + right.height && right.y < left.y + left.height).toBe(true);
                const header = page.getByTestId('workbench.header').filter({ has: resume });
                const badge = header.getByText('待验收', { exact: true });
                await expect(badge).toBeVisible();
                await page.screenshot({ path: join(suiteDir, 'workbench-header-resume.png') });
                expect(await badge.evaluate((label) => {
                    const text = document.createRange();
                    text.selectNodeContents(label);
                    return new Set(Array.from(text.getClientRects(), rect => rect.top)).size;
                }), 'Short status stays on one line beside the resume action').toBe(1);
                await select.click();
                await expect(page.getByTestId('workbench-batch-prepare')).toBeEnabled();
                await page.getByTestId('workbench-clear-selection').click();
                await expect(select).not.toBeChecked();
            } finally {
                host.close();
                // session-end permanently closes this publisher; a resumed session uses a fresh connection.
                collectors[1].disconnect();
                collectors[1].connect();
                await waitFor(async () => collectors[1].isConnected(), { timeoutMs: 20_000, context: 'reconnect target publisher' });
                collectors[1].emit('session-alive', { sid: id, time: Date.now(), thinking: false });
                await waitFor(async () => (await fetchSessionV2(relay, token, id)).active === true,
                    { timeoutMs: 20_000, context: 'restore workbench target activity' });
            }
        } catch (error) {
            throw appendBrowserDiagnostics(error, diagnostics());
        } finally {
            await page.close();
        }
    });

    test('previews a cross-machine follow-up and only posts to selected sessions', async ({ page }) => {
        test.setTimeout(180_000);
        if (!server) throw new Error('Missing workbench Relay');
        const relay = server.baseUrl;
        const hosts = machineIds.map(id => createMachineScopedSocketCollector(relay, token, id));
        try {
            await page.setViewportSize({ width: 1500, height: 1750 });
            await gotoDomContentLoadedWithRetries(page, baseUrl, 180_000);
            await waitForInitialAppUi({ page, timeoutMs: 120_000 });
            await gotoDomContentLoadedWithRetries(page, `${baseUrl}/session/workbench?happier_hmr=0`, 120_000);
            await expect(page.getByTestId('workbench.supervisor-voice.settings')).toBeVisible({ timeout: 60_000 });
            await expect(page.getByTestId('workbench-dispatch')).toHaveCount(0);
            for (const [index, host] of hosts.entries()) {
                host.connect();
                await waitFor(async () => host.isConnected(), { timeoutMs: 20_000, context: 'connect dispatch machine' });
                host.emit('machine-alive', { machineId: machineIds[index], time: Date.now() });
            }
            const draft = page.locator(`[data-testid^="workbench.card."][data-testid$=":${sessionIds[0]}"] textarea`);
            await draft.fill('Unsent private draft');
            await draft.blur();
            const sent: string[] = [];
            const message = `Check output ${randomUUID()}`;
            page.on('response', response => {
                const request = response.request();
                if (response.ok() && request.method() === 'POST' && request.postData()?.includes(message)) sent.push(request.url());
            });
            for (const id of sessionIds.slice(0, 2)) await page.getByTestId(`session-list-selection-checkbox-${id}`).click();
            await page.getByTestId('workbench-dispatch').click();
            await page.getByTestId('dispatch-message').fill(message);
            await page.getByTestId('dispatch-preview').click();
            for (const id of machineIds) await expect(page.getByRole('dialog')).toContainText(id);
            await page.getByTestId('dispatch-edit').click();
            await expect(page.getByTestId('dispatch-message')).toHaveValue(message);
            expect(sent).toEqual([]);
            await page.getByTestId('dispatch-preview').click();
            await page.screenshot({ path: join(suiteDir, 'dispatch.png') });
            await page.getByTestId('dispatch-confirm').click();
            for (const id of sessionIds.slice(0, 2)) {
                // The fixture publishes presence only. No provider consumes the Relay's pending queue.
                await expect.poll(() => sent.filter(url => url.includes(`/sessions/${id}/`)), { timeout: 20_000 }).toHaveLength(1);
                const endpoint = sent.find(url => url.includes(`/sessions/${id}/`))!;
                const receipt = endpoint.includes('/pending') ? 'unconfirmed' : 'delivered';
                await expect(page.getByTestId(`dispatch-${id}-${receipt}`)).toBeVisible();
            }
            expect(sent).toHaveLength(2);
            await expect(draft).toHaveValue('Unsent private draft');
            await page.keyboard.press('Escape');
            await draft.fill('');
        } finally { for (const host of hosts) host.close(); }
    });

    test('renders three equal-height cards with independent inputs and scrollable details', async ({ page }, testInfo) => {
        test.setTimeout(240_000);
        let failure: unknown;
        const readDiagnostics = collectBrowserDiagnostics({ page });
        try {
            await gotoDomContentLoadedWithRetries(page, baseUrl, 240_000);
            await waitForInitialAppUi({ page, timeoutMs: 120_000 });
            await page.getByTestId('session-list-open-workbench').click();
            await expect(page.getByTestId('session-workbench')).toBeVisible({ timeout: 90_000 });
            await expect(page.getByTestId('workbench.columns.3')).toBeVisible();
            const cards = page.locator('[data-testid^="workbench.card."]');
            await expect.poll(async () => cards.count()).toBeGreaterThanOrEqual(3);
            const supervisor = cards.and(page.locator(`[data-testid$=":${sessionIds[3]}"]`));
            await expect(supervisor.locator('textarea')).toBeEditable();
            await expect(supervisor.locator('[data-testid^="workbench.takeover."], [data-testid^="workbench.prepare."]')).toHaveCount(0);
            await expect(cards.locator('[data-testid^="workbench.takeover."]').first()).toBeVisible();
            const first = cards.nth(0);
            const second = cards.nth(1);
            const third = cards.nth(2);
            const bounds = await Promise.all([first.boundingBox(), second.boundingBox(), third.boundingBox()]);
            expect(bounds.every(Boolean)).toBe(true);
            expect(Math.abs(bounds[0]!.height - bounds[1]!.height)).toBeLessThan(2);
            expect(Math.abs(bounds[1]!.height - bounds[2]!.height)).toBeLessThan(2);
            expect(bounds[0]!.x).toBeLessThan(bounds[1]!.x);
            expect(bounds[1]!.x).toBeLessThan(bounds[2]!.x);
            expect(Math.abs(bounds[0]!.y - bounds[2]!.y)).toBeLessThan(2);
            const input = first.locator('textarea');
            const send = first.getByTestId('session-composer-send');
            const chat = first.getByRole('button', { name: 'View full conversation' });
            const [empty, submit, shortcut] = await Promise.all([input.boundingBox(), send.boundingBox(), chat.boundingBox()]);
            if (!empty || !submit || !shortcut) throw new Error('Missing composer controls');
            for (const button of [submit, shortcut]) {
                expect(Math.abs(button.y + button.height / 2 - empty.y - empty.height / 2), 'Keep actions beside the input').toBeLessThan(3);
            }
            expect(empty.x + empty.width).toBeLessThanOrEqual(submit.x);
            expect(submit.x + submit.width).toBeLessThanOrEqual(shortcut.x);
            await expect(send).toBeDisabled();
            await first.getByTestId('agent-input-composer-input-container').click({ position: { x: 10, y: 6 } });
            await expect(input).toBeFocused();
            await input.fill('   ');
            await expect(send).toBeDisabled();
            const neighbor = await second.locator('textarea').boundingBox();
            const line = await input.evaluate(node => parseFloat(getComputedStyle(node).lineHeight));
            await input.fill('第一行');
            await expect(send).toBeEnabled();
            await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
            await expect(input).toHaveValue('第一行');
            await input.press('Shift+Enter');
            await expect(input).toHaveValue('第一行\n');
            const height = () => input.evaluate(node => node.clientHeight);
            await expect.poll(height).toBeCloseTo(empty.height + line, 0);
            await input.fill('第一行\n第二行\n第三行\n第四行');
            await expect.poll(height).toBeCloseTo(empty.height + 3 * line, 0);
            await input.fill('第一行\n第二行\n第三行\n第四行\n第五行\n第六行');
            await expect.poll(() => input.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
            expect(await height()).toBeCloseTo(empty.height + 3 * line, 0);
            // Padding inside the scrolling viewport would expose a clipped fifth line.
            expect(await height()).toBeLessThanOrEqual(4 * line);
            await input.hover();
            await page.mouse.wheel(0, -200);
            await expect.poll(() => input.evaluate(node => node.scrollTop)).toBe(0);
            await page.mouse.wheel(0, 200);
            await expect.poll(() => input.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
            expect(await first.boundingBox()).toEqual(bounds[0]);
            expect(await second.locator('textarea').boundingBox()).toEqual(neighbor);
            await input.fill('First session draft');
            await expect.poll(height).toBe(empty.height);
            await second.locator('textarea').fill('Second session draft');
            await expect(first.locator('textarea')).toHaveValue('First session draft');
            await expect(second.locator('textarea')).toHaveValue('Second session draft');
            await expect(third.locator('textarea')).toHaveValue('');
            await expect(first).toContainText('Latest result for session', { timeout: 60_000 });
            const sidebar = page.getByTestId('sidebar-view');
            await expect(sidebar).toBeVisible();
            const beforeSidebar = await sidebar.boundingBox();
            await first.hover();
            await page.mouse.wheel(0, 400);
            await expect(first.locator('textarea')).toBeVisible();
            expect(await sidebar.boundingBox()).toEqual(beforeSidebar);
            const firstKey = await first.getAttribute('data-testid');
            const targetSessionId = firstKey?.slice(firstKey.lastIndexOf(':') + 1);
            expect(sessionIds).toContain(targetSessionId);
            const accepted = page.waitForResponse((response) => {
                const request = response.request();
                return request.method() === 'POST' && request.url().includes(`/sessions/${targetSessionId}/`)
                    && (request.postData() ?? '').includes('First session draft');
            });
            await first.getByTestId('session-composer-send').click();
            const response = await accepted;
            expect(response.status()).toBeGreaterThanOrEqual(200);
            expect(response.status()).toBeLessThan(300);
            await expect(first.locator('textarea')).toHaveValue('', { timeout: 20_000 });
            await expect(second.locator('textarea')).toHaveValue('Second session draft');
            if (!server || !token || !targetSessionId || !firstKey) throw new Error('Local target fixture is unavailable');
            const editingKey = await second.getAttribute('data-testid');
            if (!editingKey) throw new Error('Editing card has no stable key');
            const editingCard = page.getByTestId(editingKey);
            await editingCard.locator('textarea').focus();
            const editingPosition = await editingCard.boundingBox();
            const targetIndex = sessionIds.indexOf(targetSessionId);
            collectors[targetIndex].emit('session-end', { sid: targetSessionId, time: Date.now() });
            await waitFor(async () => (await fetchSessionV2(server!.baseUrl, token, targetSessionId)).active === false,
                { timeoutMs: 20_000, context: 'close the earlier workbench fixture before deletion' });
            const deleted = await fetchJson(`${server.baseUrl}/v1/sessions/${targetSessionId}`, {
                method: 'DELETE', headers: { Authorization: `Bearer ${token}` }, timeoutMs: 20_000,
            });
            expect(deleted.status).toBe(200);
            removedSessionId = targetSessionId;
            collectors[targetIndex].close();
            const placeholderId = `workbench.placeholder.${firstKey.slice('workbench.card.'.length)}`;
            await expect(page.getByTestId(placeholderId)).toBeAttached({ timeout: 20_000 });
            expect(await editingCard.boundingBox()).toEqual(editingPosition);
            await expect(editingCard.locator('textarea')).toHaveValue('Second session draft');
            await editingCard.locator('textarea').blur();
            await expect(page.getByTestId(placeholderId)).toHaveCount(0);
            await expect(editingCard.locator('textarea')).toHaveValue('Second session draft');
            await page.screenshot({ path: join(suiteDir, 'workbench-desktop.png'), fullPage: false });
        } catch (error) {
            failure = error;
        } finally {
            const diagnostics = readDiagnostics();
            if (failure) throw appendBrowserDiagnostics(failure, diagnostics);
            await testInfo.attach('browser-diagnostics', { body: diagnostics, contentType: 'text/plain' });
        }
    });

    test('groups real archived sessions by machine and directory with independent folding', async ({ page }) => {
        test.setTimeout(180_000);
        if (!server || !token) throw new Error('Local Relay fixture is unavailable');
        const archiveIndicesByMachine = new Map<number, number>();
        for (let index = 0; index < sessionIds.length; index += 1) {
            if (sessionIds[index] !== removedSessionId && !archiveIndicesByMachine.has(index % 2)) archiveIndicesByMachine.set(index % 2, index);
        }
        for (const index of archiveIndicesByMachine.values()) {
            collectors[index].emit('session-end', { sid: sessionIds[index], time: Date.now() });
            await waitFor(async () => (await fetchSessionV2(server!.baseUrl, token, sessionIds[index])).active === false,
                { timeoutMs: 20_000, context: 'settle archived fixture publisher' });
            const archived = await fetchJson(`${server.baseUrl}/v2/sessions/${sessionIds[index]}/archive`, {
                method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: '{}', timeoutMs: 20_000,
            });
            expect(archived.status).toBe(200);
        }
        await gotoDomContentLoadedWithRetries(page, baseUrl, 180_000);
        await waitForInitialAppUi({ page, timeoutMs: 120_000 });
        await gotoDomContentLoadedWithRetries(page, `${baseUrl}/session/archived?happier_hmr=0`, 120_000);
        const machines = page.locator('[data-testid^="archive-machine:"]');
        const directories = page.locator('[data-testid^="archive-directory:"]');
        const sessions = page.locator('[data-testid^="archived-session:"]');
        await expect(machines).toHaveCount(2, { timeout: 60_000 });
        await expect(directories).toHaveCount(2);
        await expect(sessions).toHaveCount(2);
        // Virtualized DOM order may change when recycled headers re-enter. Keep the exact group,
        // rather than letting a positional locator click the other directory after expansion.
        const directoryKey = await directories.first().getAttribute('data-testid');
        if (!directoryKey) throw new Error('Archive directory has no stable key');
        const directoryParts = JSON.parse(directoryKey.slice('archive-directory:'.length)) as unknown[];
        const machineKey = `archive-machine:${JSON.stringify(directoryParts.slice(0, 2))}`;
        const directory = page.getByTestId(directoryKey);
        const machine = page.getByTestId(machineKey);
        await directory.click();
        await expect(sessions).toHaveCount(1);
        await machine.click();
        await expect(directories).toHaveCount(1);
        await machine.click();
        await expect(directories).toHaveCount(2);
        await expect(sessions).toHaveCount(1);
        await directory.click();
        await expect(sessions).toHaveCount(2);
        // Counts alone miss readable headers hidden underneath recycled session cards.
        await expect.poll(async () => page.locator('[data-testid^="archive-machine:"], [data-testid^="archive-directory:"], [data-testid^="archived-session:"]')
            .evaluateAll((elements) => {
                const bounds = elements.map((element) => ({ id: element.getAttribute('data-testid'), box: element.getBoundingClientRect() }))
                    .filter(({ box }) => box.height > 0).sort((left, right) => left.box.top - right.box.top);
                return bounds.flatMap((item, index) => index > 0 && bounds[index - 1].box.bottom > item.box.top + 1
                    ? [{ previous: { id: bounds[index - 1].id, y: bounds[index - 1].box.top, height: bounds[index - 1].box.height },
                        next: { id: item.id, y: item.box.top, height: item.box.height },
                        previousContainers: (() => {
                            let parent = elements.find(element => element.getAttribute('data-testid') === bounds[index - 1].id)?.parentElement;
                            const containers = [];
                            for (let depth = 0; parent && depth < 3; depth += 1, parent = parent.parentElement) {
                                const box = parent.getBoundingClientRect();
                                containers.push({ y: box.top, height: box.height, inline: parent.getAttribute('style') });
                            }
                            return containers;
                        })() }] : []);
            }), { message: 'Expanded archive headers and sessions must not overlap' }).toEqual([]);
        await page.screenshot({ path: join(suiteDir, 'archive-grouped.png'), fullPage: false });
        const restoreCardKey = await sessions.first().getAttribute('data-testid');
        if (!restoreCardKey) throw new Error('Archive restore card has no stable key');
        await page.getByTestId(restoreCardKey).getByRole('button', { name: /unarchive/i }).click();
        await expect(sessions).toHaveCount(1, { timeout: 20_000 });
        await expect(page).toHaveURL(/\/session\/archived/);

        // The restored session is still stopped. Hiding inactive rows in the main list
        // should make it available in its own tree above the remaining archived session.
        await patchPlainAccountSettingsV2({ baseUrl: server.baseUrl, token, settingsPatch: { hideInactiveSessions: true } });
        await page.reload({ waitUntil: 'domcontentloaded' });
        const inactiveMachine = page.locator('[data-testid^="inactive-machine:"]');
        const inactiveDirectory = page.locator('[data-testid^="inactive-directory:"]');
        const restored = page.getByTestId(restoreCardKey);
        await expect(inactiveMachine).toBeVisible({ timeout: 60_000 });
        await expect(inactiveDirectory).toBeVisible();
        await expect(restored).toBeVisible();
        const restoredId = sessionIds.find(id => restoreCardKey.endsWith(`:${id}`));
        if (!restoredId) throw new Error('Restored card does not match a fixture session');
        const { activeAt } = await fetchSessionV2(server.baseUrl, token, restoredId);
        const lastActive = await page.evaluate(time => new Date(time).toLocaleString(), activeAt);
        await expect(restored).toContainText(lastActive);
        await expect(restored).not.toContainText('/tmp/workbench-project-');
        await expect(restored.getByRole('button', { name: /unarchive|delete/i })).toHaveCount(0);
        await expect(sessions).toHaveCount(2);
        await inactiveDirectory.click();
        await expect(restored).toHaveCount(0);
        await expect(sessions).toHaveCount(1);
        await inactiveMachine.click();
        await expect(inactiveDirectory).toHaveCount(0);
        await expect(directories).toHaveCount(1);
        await inactiveMachine.click();
        await expect(restored).toHaveCount(0);
        await inactiveDirectory.click();
        await expect(restored).toBeVisible();
        await page.screenshot({ path: join(suiteDir, 'inactive-and-archived-grouped.png') });
    });
});
