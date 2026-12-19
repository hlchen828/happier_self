import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { SupervisionSettingsV1Schema } from '@happier-dev/protocol';
import { decodeBase64, decryptWithDataKey, encodeBase64, encryptWithDataKey } from '@/api/encryption';
import type { Credentials } from '@/persistence';
import { readProtectedLocalStateFile, writeProtectedLocalStateFileAtomic } from '@/utils/fs/protectedLocalState';

const intent = z.object({
    controllerAccountId: z.string().min(1),
    grantCreatedAt: z.number().int().nonnegative(),
    settings: SupervisionSettingsV1Schema,
}).strict();

/** The identity key stays on this host. Never use the machine resource key shared with grant recipients. */
export function managedSupervisionIntent(location: { root: string; serverUrl: string }, machineId: string, encryption: Credentials['encryption']) {
    if (encryption?.type !== 'dataKey') throw new Error('Managed supervision requires an encrypted machine identity');
    const scope = createHash('sha256').update(JSON.stringify(['managed-supervision-v1', location.serverUrl, machineId,
        encodeBase64(encryption.publicKey)])).digest('hex');
    const path = join(location.root, `${scope}.intent`);
    const envelope = z.object({ scope: z.literal(scope), value: intent.nullable() }).strict();
    return {
        async read() {
            let data: string;
            try { data = await readProtectedLocalStateFile(path); }
            catch (error) {
                if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return null;
                throw error;
            }
            const { value } = envelope.parse(decryptWithDataKey(decodeBase64(data), encryption.machineKey));
            if (value && (!value.settings.enabled || value.settings.machineId !== machineId || value.settings.profileId !== null)) {
                throw new Error('Invalid managed supervision intent');
            }
            return value;
        },
        async write(value: z.infer<typeof intent> | null) {
            const encrypted = encryptWithDataKey({ scope, value }, encryption.machineKey);
            await writeProtectedLocalStateFileAtomic(path, encodeBase64(encrypted));
        },
    };
}
