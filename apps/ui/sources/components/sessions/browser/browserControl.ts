import { remoteRpcIssue } from '@/sync/runtime/rpcErrors';
import type { SessionBrowserReply } from '@happier-dev/protocol';

type Page = Extract<SessionBrowserReply, { ok: true }>;

export function browserControl(page: Pick<Page, 'control' | 'controllerAccountId'> | null, accountId: string) {
    const other = page?.controllerAccountId && page.controllerAccountId !== accountId ? page.controllerAccountId : null;
    return {
        manual: page?.control === 'user' && !other,
        takeover: { action: 'takeover', ...(other ? { confirmControllerId: other } : {}) } as const,
    };
}

export function browserFailure(error: unknown) {
    const issue = remoteRpcIssue(error);
    if (issue === 'missing') return 'remoteAccess.machineCli';
    if (issue === 'denied' || error === 'forbidden') return 'remoteAccess.denied';
    if (error === 'stale' || error === 'closed') return 'sessionBrowser.stale';
    if (error === 'unavailable') return 'sessionBrowser.chromium';
    return 'sessionBrowser.failure';
}
