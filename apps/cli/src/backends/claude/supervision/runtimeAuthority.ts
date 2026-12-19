/** Coalesce concurrent shutdown and provider cleanup. */
export function createRuntimeRelease(release: () => Promise<void>): () => Promise<void> {
    let pending: Promise<void> | undefined;
    return () => pending ??= release().catch(error => {
        pending = undefined;
        throw error;
    });
}

export async function readGrantedTarget<T>(check: () => Promise<void>, read: () => Promise<T>): Promise<T> {
    await check();
    const result = await read();
    await check();
    return result;
}
