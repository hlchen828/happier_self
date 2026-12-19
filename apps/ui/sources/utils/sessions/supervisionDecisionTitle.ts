import type { SupervisionDecisionV1 as Decision } from '@happier-dev/protocol';
import { t } from '@/text';

function decisionOutcome(outcome: Decision['outcome']) {
    switch (outcome) {
        case 'suggested': return t('supervision.suggested');
        case 'executed': return t('supervision.executed');
        case 'blocked': return t('supervision.blocked');
        case 'failed': return t('supervision.failed');
    }
}

export function isCancelledInspection(decision: Decision) {
    return decision.action === 'workbench.inspect' && decision.outcome === 'failed' && decision.reason === 'inspection_cancelled';
}

export function decisionReason(decision: Decision) {
    if (decision.action !== 'workbench.inspect' || decision.outcome !== 'failed') return decision.reason;
    if (isCancelledInspection(decision)) return null;
    return t(decision.reason === 'target_changed' ? 'sessionWorkbench.targetChanged' : 'sessionWorkbench.inspectFailed');
}

export function decisionTitle(decision: Decision) {
    const outcome = isCancelledInspection(decision) ? t('session.agentActivity.status.cancelled') : decisionOutcome(decision.outcome);
    return `${outcome} · ${new Date(decision.at).toLocaleString()}`;
}
