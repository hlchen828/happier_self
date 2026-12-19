import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { SupervisionDecisionV1Schema, type SupervisionDecisionV1 } from '@happier-dev/protocol';
import { encrypt, decrypt } from '@/api/encryption';
import type { Credentials } from '@/persistence';
import { readProtectedLocalStateFile, writeProtectedLocalStateFileAtomic } from '@/utils/fs/protectedLocalState';
import { rerankHitsWithEmbeddings } from '../memory/deepIndex/embeddings/rerankHitsWithEmbeddings';
import type { SupervisionTarget } from './supervisionExperience';

/** Parent directory is already scoped by active relay. Never fall back to a plaintext journal. */
export async function openDecisionJournal(params: {
    root: string; accountId: string | null; machineId: string; grantCreatedAt?: number; encryption: Credentials['encryption'];
}) {
    const { encryption } = params;
    const history: SupervisionDecisionV1[] = [];
    if (!encryption || !params.accountId) return { history, persistent: false, save: async (_rows: readonly SupervisionDecisionV1[]) => {} };
    // Older managed journals cannot attest their grant generation. Keep them separate; preserve owned history.
    const identity = params.grantCreatedAt === undefined ? [params.accountId, params.machineId]
        : [params.accountId, params.machineId, params.grantCreatedAt];
    const scope = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    const path = join(params.root, `${scope}.cases`);
    const key = encryption.type === 'legacy' ? encryption.secret : encryption.machineKey;
    try {
        const data = await readProtectedLocalStateFile(path);
        const stored: unknown = decrypt(key, encryption.type, Buffer.from(data, 'base64'));
        if (!stored || typeof stored !== 'object' || !('scope' in stored) || stored.scope !== scope || !('rows' in stored) || !Array.isArray(stored.rows)) {
            throw new Error('Invalid supervision history');
        }
        for (const row of stored.rows) history.push(SupervisionDecisionV1Schema.parse(row));
    } catch (error) {
        if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    let writing = Promise.resolve();
    return {
        history, persistent: true,
        save(rows: readonly SupervisionDecisionV1[]) {
            const write = writing.then(async () => {
                const encrypted = encrypt(key, encryption.type, { scope, rows });
                await writeProtectedLocalStateFileAtomic(path, Buffer.from(encrypted).toString('base64'));
            });
            // The caller reports individual write failures. A failed write must not poison later saves.
            writing = write.catch(() => undefined);
            return write;
        },
    };
}

type Embeddings = {
    embedQuery(text: string): Promise<Float32Array>;
    embedDocuments(texts: readonly string[]): Promise<readonly Float32Array[]>;
};

/** Only explicitly configured local embeddings; never send decisions to a second provider. */
export async function resolveCaseEmbeddings(): Promise<Embeddings | null> {
    const { readMemorySettingsFromDisk } = await import('@/settings/memorySettings');
    const settings = await readMemorySettingsFromDisk();
    if (!settings.enabled) return null;
    const { resolveOperationalMemoryEmbeddingsSettings } = await import('../memory/resolveOperationalMemoryEmbeddingsSettings');
    const resolved = resolveOperationalMemoryEmbeddingsSettings(settings.embeddings);
    if (!resolved?.enabled || resolved.providerConfig?.kind !== 'local_transformers') return null;
    const { resolveEmbeddingsProvider } = await import('../memory/deepIndex/embeddings/resolveEmbeddingsProvider');
    const { resolveMemoryIndexPaths } = await import('../memory/memoryIndexPaths');
    const result = await resolveEmbeddingsProvider({ settings: resolved, cacheDir: join(resolveMemoryIndexPaths().modelsDir, 'transformers') });
    return result.provider;
}

export async function searchDecisionCases(params: {
    target: SupervisionTarget; records: readonly SupervisionDecisionV1[]; query: string; count: number; embeddings: Embeddings | null;
}) {
    const { target, embeddings } = params;
    const cases = params.records.filter(row => row.sessionId === target.sessionId && row.machineId === target.machineId
        && row.project === target.project && row.outcome === 'executed');
    const texts = cases.map(row => `${row.summary}\n${row.reason}`);
    const terms = params.query.toLowerCase().split(/\s+/u).filter(Boolean);
    const vectors = embeddings && texts.length ? await embeddings.embedDocuments(texts) : [];
    const hits = cases.map((item, index) => ({
        id: item.id, embedding: vectors[index] ?? null,
        baseScore: terms.filter(term => texts[index]?.toLowerCase().includes(term)).length / Math.max(terms.length, 1),
    }));
    const ranking = embeddings && hits.length ? rerankHitsWithEmbeddings({ hits, queryEmbedding: await embeddings.embedQuery(params.query), weights: { wFts: 0, wEmb: 1 } })
        : hits.filter(hit => hit.baseScore > 0).sort((a, b) => b.baseScore - a.baseScore);
    const byId = new Map(cases.map(item => [item.id, item]));
    return { method: embeddings ? 'semantic' : 'keyword', cases: ranking.slice(0, params.count).map(row => byId.get(row.id)!) };
}
