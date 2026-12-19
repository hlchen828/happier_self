import { expect, it } from 'vitest';
import { SessionBrowserCommandSchema, SessionBrowserPageActionSchema, SessionBrowserReplySchema } from './sessionBrowser';

it('limits recovery and dialog decisions to the human control plane', () => {
    for (const command of [{ action: 'recover' }, { action: 'respondDialog', dialogId: 'd', accept: true, promptText: 'answer' }]) {
        expect(SessionBrowserCommandSchema.safeParse(command).success).toBe(true);
        expect(SessionBrowserPageActionSchema.safeParse(command).success).toBe(false);
    }
    expect(SessionBrowserCommandSchema.safeParse({ action: 'respondDialog', accept: true }).success).toBe(false);
    const reply = { ok: true, revision: 'r', control: 'user', activeTab: 'a', url: 'about:blank', tabs: [{ id: 'a', title: '',
        recovery: true, recovering: true, unresponsive: true, dialog: { id: 'd', type: 'prompt', message: 'Name', origin: 'https://example.org', defaultPrompt: 'anon' } }] };
    expect(SessionBrowserReplySchema.parse(reply)).toEqual(reply);
});
