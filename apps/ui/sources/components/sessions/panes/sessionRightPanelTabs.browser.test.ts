import { describe, expect, it } from 'vitest';
import { getSessionRightPanelTabs } from './sessionRightPanelTabs';
import { parseSessionPaneUrlState } from './url/sessionPaneUrlState';

describe('remote browser navigation', () => {
    it('offers browser independently of terminal availability only after relay support is known', () => {
        expect(getSessionRightPanelTabs(true, 0).map(tab => tab.id)).not.toContain('browser');
        expect(getSessionRightPanelTabs(false, 0, true).map(tab => tab.id)).toContain('browser');
        expect(parseSessionPaneUrlState({ right: 'browser' })?.rightTabId).toBe('browser');
    });
});
