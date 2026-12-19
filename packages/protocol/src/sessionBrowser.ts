import { z } from 'zod';

// Commands, never an arbitrary CDP tunnel. The caller cannot select another target or context.
export const SessionBrowserPageActionSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('navigate'), url: z.string().url().refine(value => {
        try {
            const parsed = new URL(value);
            return ['https:', 'http:'].includes(parsed.protocol) && !parsed.username && !parsed.password;
        } catch { return false; }
    }) }).strict(),
    z.object({ action: z.enum(['back', 'forward', 'reload', 'snapshot']) }).strict(),
    z.object({ action: z.literal('click'), x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict(),
    z.object({ action: z.literal('scroll'), deltaX: z.number().finite(), deltaY: z.number().finite() }).strict(),
    z.object({ action: z.literal('text'), text: z.string() }).strict(),
    z.object({ action: z.literal('key'), key: z.enum(['Enter', 'Tab', 'Backspace', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight']) }).strict(),
]);
export type SessionBrowserPageAction = z.infer<typeof SessionBrowserPageActionSchema>;
// Limit the remote compositor to a UHD pixel budget (including portrait panels).
export const BROWSER_MAX_PIXELS = 3840 * 2160;
export const BROWSER_MAX_EDGE = 3840;
const edge = z.number().int().positive().max(BROWSER_MAX_EDGE);
const viewport = z.object({ width: edge, height: edge }).strict();
const point = { x: z.number().min(0).max(1), y: z.number().min(0).max(1) };
export const BrowserInputKeySchema = z.enum(['Enter', 'Tab', 'Backspace', 'Escape', 'ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight',
    'Delete', 'Home', 'End', 'PageUp', 'PageDown', 'a', 'z', 'y']);
// Surface gestures are human-only. Keep these outside the model-facing action schema.
const interaction = z.union([
    viewport.extend({ action: z.literal('resize') }).refine(size => size.width * size.height <= BROWSER_MAX_PIXELS),
    z.object({ action: z.literal('touch'), phase: z.enum(['start', 'move', 'end', 'cancel']), ...point }).strict(),
    z.object({ action: z.literal('pointer'), phase: z.enum(['down', 'move', 'up', 'cancel']), ...point,
        count: z.number().int().min(1).max(3).optional() }).strict(),
    z.object({ action: z.literal('wheel'), ...point, deltaX: z.number().finite(), deltaY: z.number().finite() }).strict(),
    z.object({ action: z.literal('shortcut'), key: BrowserInputKeySchema, modifiers: z.number().int().min(0).max(15) }).strict(),
]);
export type SessionBrowserInteraction = z.infer<typeof interaction>;
export const SessionBrowserCommandSchema = z.union([
    interaction,
    // Omission reconnects an existing workspace or creates a private one. Only an
    // explicit human open can join the machine owner's temporary shared context.
    z.object({ action: z.literal('open'), sharedLogin: z.literal(true).optional(), initialControl: z.literal('agent').optional() }).strict(),
    z.object({ action: z.literal('takeover'), confirmControllerId: z.string().min(1).optional() }).strict(),
    z.object({ action: z.enum(['close', 'shareView', 'handoff', 'newTab', 'recover']) }).strict(),
    z.object({ action: z.literal('respondDialog'), dialogId: z.string().min(1), accept: z.boolean(), promptText: z.string().optional() }).strict(),
    z.object({ action: z.enum(['switchTab', 'closeTab']), tab: z.string().min(1) }).strict(),
    z.object({ action: z.literal('frame'), after: z.string() }).strict(),
    SessionBrowserPageActionSchema,
]);
export type SessionBrowserCommand = z.infer<typeof SessionBrowserCommandSchema>;
export const SessionBrowserRequestSchema = z.object({
    sessionId: z.string().min(1).refine(id => id === id.trim()),
    source: z.enum(['user', 'agent']),
    command: SessionBrowserCommandSchema,
    revision: z.string().optional(),
}).strict();
export type SessionBrowserRequest = z.infer<typeof SessionBrowserRequestSchema>;
const dialog = z.object({
    id: z.string().min(1), type: z.enum(['alert', 'confirm', 'prompt', 'beforeunload']),
    message: z.string(), origin: z.string(), defaultPrompt: z.string().optional(),
}).strict();
export type SessionBrowserDialog = z.infer<typeof dialog>;
export const SessionBrowserReplySchema = z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(false), error: z.enum(['unavailable', 'forbidden', 'stale', 'closed', 'failed', 'mode-conflict']) }).strict(),
    z.object({
        ok: z.literal(true), closed: z.boolean().optional(), revision: z.string(), sharedLogin: z.literal(true).optional(),
        controllerAccountId: z.string().min(1).optional(),
        control: z.enum(['user', 'agent-view', 'agent']), activeTab: z.string(), tabs: z.array(z.object({
            // The workbench.20261215.02 reader strips unknown tab fields but rejects new top-level fields.
            id: z.string(), title: z.string(), viewport: viewport.optional(), editable: z.boolean().optional(), deferResize: z.literal(true).optional(),
            recovery: z.literal(true).optional(), recovering: z.literal(true).optional(), unresponsive: z.literal(true).optional(), dialog: dialog.optional(),
        })),
        url: z.string(), frameId: z.string().optional(), jpeg: z.string().optional(),
    }).strict(),
]);
export type SessionBrowserReply = z.infer<typeof SessionBrowserReplySchema>;
