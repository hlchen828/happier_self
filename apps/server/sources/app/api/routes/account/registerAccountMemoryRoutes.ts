import { z } from 'zod';
import { readMemorySearchAccount } from '@/app/account/memorySearchConsent';
import { markAccountChanged } from '@/app/changes/markAccountChanged';
import { buildUpdateAccountUpdate, eventRouter } from '@/app/events/eventRouter';
import { afterTx, inTx } from '@/storage/inTx';
import { randomKeyNaked } from '@/utils/keys/randomKeyNaked';
import type { Fastify } from '../../types';

const consentSchema = z.object({ enabled: z.boolean() }).strict();

/** Read and change only the authenticated human account's server-verifiable consent. */
export function registerAccountMemoryRoutes(app: Fastify): void {
    app.get('/v1/account/memory', {
        preHandler: app.authenticate,
        schema: { response: { 200: consentSchema, 403: z.object({ error: z.literal('human-account-required') }) } },
    }, async (request, reply) => {
        const account = await readMemorySearchAccount(request.userId);
        if (!account) return reply.code(403).send({ error: 'human-account-required' });
        return reply.send({ enabled: account.enabled });
    });

    app.put('/v1/account/memory', {
        preHandler: app.authenticate,
        schema: { body: consentSchema, response: { 200: consentSchema, 403: z.object({ error: z.literal('human-account-required') }) } },
    }, async (request, reply) => {
        const enabled = request.body.enabled;
        const result = await inTx(async (tx) => {
            const account = await readMemorySearchAccount(request.userId, tx);
            if (!account) return null;
            const changed = await tx.account.updateMany({
                where: { id: request.userId, memorySearchEnabled: !enabled },
                data: { memorySearchEnabled: enabled, memorySearchRevision: { increment: 1 } },
            });
            if (changed.count > 0) {
                const cursor = await markAccountChanged(tx, { accountId: request.userId, kind: 'account', entityId: 'self' });
                afterTx(tx, () => {
                    eventRouter.emitUpdate({
                        userId: request.userId,
                        payload: buildUpdateAccountUpdate(request.userId, { memorySearchEnabled: enabled }, cursor, randomKeyNaked(12)),
                        recipientFilter: { type: 'user-scoped-only' },
                    });
                });
            }
            return { enabled };
        });
        if (!result) return reply.code(403).send({ error: 'human-account-required' });
        return reply.send(result);
    });
}
