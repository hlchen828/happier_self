import { join } from 'node:path';
import { configuration } from '@/configuration';
import { managedSupervisionIntent } from './managedSupervisionIntent';
import type { SocketRpcSupervisionAuthorization } from '@happier-dev/protocol/socketRpc';
import { DEFAULT_SUPERVISION_SETTINGS_V1, SupervisionSettingsV1Schema,
    type SupervisionSettingsV1, type SupervisionRuntimeStateV1 } from '@happier-dev/protocol';
import { requireCatalogEntry } from '@/backends/catalog';
import { bootstrapAccountSettingsContext } from '@/settings/accountSettings/bootstrapAccountSettingsContext';
import { getActiveAccountSettingsSnapshot, subscribeActiveAccountSettingsSnapshot } from '@/settings/accountSettings/activeAccountSettingsSnapshot';
import { logger } from '@/ui/logger';
import { SupervisionStartupError } from './supervisionTypes';
import type { SupervisionRuntimeFactory, SupervisionRuntimeHandle, SupervisionRuntimeStartParams } from './supervisionTypes';

function runtimeChoice(settings: SupervisionSettingsV1): string {
    return JSON.stringify([settings.enabled, settings.machineId, settings.agentId, settings.profileId, settings.modelId]);
}

/** One daemon-owned instance. Account preferences choose placement, never target grants. */
export class SupervisionWorker {
    private desired = DEFAULT_SUPERVISION_SETTINGS_V1;
    private controller: Extract<SocketRpcSupervisionAuthorization, { kind: 'account' }> | undefined;
    private active: Readonly<{ controller: AbortController; settings: SupervisionSettingsV1; handle: SupervisionRuntimeHandle }> | null = null;
    private starting: AbortController | null = null;
    private reconciliation: Promise<void> = Promise.resolve();
    private stopped = false;
    private connected = false;
    private connection = 0;
    private state: SupervisionRuntimeStateV1 = { state: 'stopped', sessionId: null, runtimeId: null };

    private readonly intent: ReturnType<typeof managedSupervisionIntent> | undefined;

    constructor(private readonly params: Omit<SupervisionRuntimeStartParams, 'settings' | 'signal' | 'onState'> & Readonly<{
        recovery?: { root: string; serverUrl: string };
        resolveFactory: (agentId: string) => SupervisionRuntimeFactory | undefined;
        publishState: (state: SupervisionRuntimeStateV1) => void;
    }>) {
        this.intent = params.recovery && params.machine.managedSupervisionHost
            ? managedSupervisionIntent(params.recovery, params.machineId, params.credentials.encryption) : undefined;
    }

    /** Called before exposing the configure handler. This is intent, not an admission or an administrator role. */
    async restore(): Promise<void> {
        try {
            const saved = await this.intent?.read();
            if (!saved) return;
            this.desired = saved.settings;
            this.controller = { v: 1, kind: 'account', accountId: saved.controllerAccountId,
                machineGrant: { createdAt: saved.grantCreatedAt, administrator: false } };
        } catch {
            logger.warn('[supervision] Cannot read managed preferences; restart supervision from the controller account');
        }
    }

    getState = (): SupervisionRuntimeStateV1 => this.state;

    getStateFor = (source?: SocketRpcSupervisionAuthorization): SupervisionRuntimeStateV1 => {
        const controller = this.controller;
        if (!controller && !source) return this.state; // Direct owners use the ordinary account transport.
        if (controller && source?.kind === 'account' && source.accountId === controller.accountId
            && source.machineGrant?.createdAt === controller.machineGrant?.createdAt) return this.state;
        return { state: this.state.state, sessionId: null, runtimeId: null };
    };

    inspection = (request: Parameters<SupervisionRuntimeHandle['inspection']>[0], source?: SocketRpcSupervisionAuthorization): void => {
        const active = this.active;
        const key = 'inspect' in request ? request.inspect : request.cancelInspect;
        if (!active || !this.connected || active.controller.signal.aborted || this.getStateFor(source).runtimeId !== key.runtimeId
            || this.state.state !== 'running' || (this.controller && 'inspect' in request
                && request.inspect.targets.some(target => target.machineId !== this.params.machineId))
            || active.handle.sessionId !== key.sessionId || active.handle.runtimeId !== key.runtimeId) {
            throw new Error('Supervision runtime unavailable');
        }
        active.handle.inspection(request);
    };

    // Reuse the existing machine grant change stream. The Relay independently verifies
    // every token and target action even if this notification is delayed or lost.
    reconcileGrant = async (): Promise<void> => {
        const source = this.controller;
        const connection = this.connection;
        if (!source?.machineGrant || !this.connected || this.stopped) return;
        try {
            if (await this.params.machine.checkManagedSupervision(source.accountId, source.machineGrant.createdAt)) return;
        } catch {
            if (this.controller !== source || connection !== this.connection || this.stopped) return;
            logger.warn('[supervision] Cannot verify controller after grant change; stopping');
            this.abortRuntime();
            this.publish({ state: 'failed', sessionId: null, runtimeId: null, failureReason: 'relay_unavailable' });
            return;
        }
        if (this.controller !== source || connection !== this.connection || this.stopped) return;
        logger.infoFile('[supervision] Stopping revoked controller', { accountId: source.accountId, machineId: this.params.machineId });
        await this.update({ ...DEFAULT_SUPERVISION_SETTINGS_V1, machineId: this.params.machineId }, source)
            .catch(() => logger.warn('[supervision] Failed to retire revoked preferences'));
    };

    update(settings: SupervisionSettingsV1, source?: SocketRpcSupervisionAuthorization): Promise<void> {
        if (this.stopped) return this.reconciliation;
        if (source && (source.kind !== 'account' || !source.machineGrant || settings.machineId !== this.params.machineId)) {
            return Promise.reject(new Error('Invalid supervision grant'));
        }
        // Account snapshot updates refer to the daemon identity, not the remote human account.
        if (!source && this.controller) return this.reconciliation;
        const changingAccount = source?.accountId !== this.controller?.accountId;
        const replacing = changingAccount || source?.machineGrant?.createdAt !== this.controller?.machineGrant?.createdAt;
        if (!changingAccount && source?.machineGrant && this.controller?.machineGrant
            && source.machineGrant.createdAt < this.controller.machineGrant.createdAt) {
            return Promise.reject(new Error('Stale supervision grant'));
        }
        if (changingAccount && this.desired.enabled && this.desired.machineId === this.params.machineId
            && !source?.machineGrant?.administrator) {
            return Promise.reject(new Error('Another account controls this supervisor'));
        }
        if (!source && this.state.state === 'failed' && JSON.stringify(settings) === JSON.stringify(this.desired)) return this.reconciliation;
        if (replacing || !settings.enabled || runtimeChoice(settings) !== runtimeChoice(this.desired)) {
            // Never expose the previous actor's last projection while waiting for shutdown.
            if (replacing || !settings.enabled) this.publish({ state: this.active ? 'stopping' : 'stopped', sessionId: null, runtimeId: null });
            this.controller = settings.enabled ? source : undefined;
            this.abortRuntime();
        }
        this.desired = settings;
        return this.schedule(source);
    }

    private schedule(command?: Extract<SocketRpcSupervisionAuthorization, { kind: 'account' }>): Promise<void> {
        const settings = this.desired;
        const source = this.controller;
        const connection = this.connection;
        const superseded = () => this.stopped || settings !== this.desired || source !== this.controller || connection !== this.connection;
        const next = this.reconciliation.then(async () => {
            if (command?.machineGrant && this.intent) {
                // Persist in command order, including an explicit stop even when the daemon exits during cleanup.
                await this.intent.write(settings.enabled && settings.profileId === null ? {
                    controllerAccountId: command.accountId, grantCreatedAt: command.machineGrant.createdAt, settings,
                } : null);
            }
            if (superseded()) return;
            try {
                if (!command && this.connected && this.intent && source?.machineGrant) {
                    this.publish({ state: 'starting', sessionId: null, runtimeId: null });
                    const current = await this.params.machine.checkManagedSupervision(source.accountId, source.machineGrant.createdAt)
                        .catch(() => { throw new SupervisionStartupError('relay_unavailable'); });
                    if (superseded()) return;
                    if (!current) {
                        // A configure arriving during the atomic write owns the next reconciliation.
                        // Never start that controller until its own settings have been persisted.
                        await this.intent.write(null);
                        if (superseded()) return;
                        this.controller = undefined;
                        this.desired = DEFAULT_SUPERVISION_SETTINGS_V1;
                    }
                }
                await this.reconcile(connection);
            } catch (error) {
                if (superseded() || !this.connected) return;
                const failureReason = error instanceof SupervisionStartupError ? error.reason : 'startup_failed';
                logger.warn('[supervision] Runtime reconciliation failed', { failureReason });
                this.publish({ state: 'failed', sessionId: null, runtimeId: null, failureReason });
            }
        });
        this.reconciliation = next.catch(() => {
            logger.warn('[supervision] Could not save managed preferences');
            if (settings === this.desired && !this.stopped) {
                this.abortRuntime();
                this.publish({ state: 'failed', sessionId: null, runtimeId: null, failureReason: 'startup_failed' });
            }
        });
        return command ? next : this.reconciliation;
    }

    setConnected(connected: boolean): Promise<void> {
        if (this.connected === connected || this.stopped) return this.reconciliation;
        this.connection++;
        this.connected = connected;
        if (!connected) this.abortRuntime();
        if (this.state.state === 'failed' && this.state.failureReason !== 'relay_unavailable') return this.reconciliation;
        return this.schedule();
    }

    private abortRuntime(): void {
        // Retire cancellation before waiting for shutdown, without clearing a terminal failure on disconnect.
        if (this.state.state === 'running') this.publish({ state: 'stopping', sessionId: null, runtimeId: null });
        this.starting?.abort();
        this.active?.controller.abort();
    }

    async stop(): Promise<void> {
        this.stopped = true;
        this.abortRuntime();
        await this.reconciliation;
        if (this.active) await this.active.handle.stop();
        this.active = null;
        this.publish({ state: 'stopped', sessionId: null, runtimeId: null });
    }

    private publish(state: SupervisionRuntimeStateV1): void {
        if (JSON.stringify(state) === JSON.stringify(this.state)) return;
        this.state = state;
        this.params.publishState(state);
    }

    private async reconcile(connection: number): Promise<void> {
        const settings = this.desired;
        if (this.stopped) return;
        if (this.active && this.state.state !== 'failed' && !this.active.controller.signal.aborted && runtimeChoice(this.active.settings) === runtimeChoice(settings)) {
            this.active.handle.setPreferences(settings);
            return;
        }
        if (this.active) {
            this.active.controller.abort();
            this.publish({ state: 'stopping', sessionId: null, runtimeId: null });
            await this.active.handle.stop();
            this.active = null;
            // A newer update already queued its own reconciliation during shutdown.
            // Never create a session or start a model with the superseded choice.
            if (this.stopped || settings !== this.desired || connection !== this.connection) return;
        }
        if (!this.connected || !settings.enabled || settings.machineId !== this.params.machineId) {
            this.publish({ state: 'stopped', sessionId: null, runtimeId: null }); return;
        }
        // Managed control carries no controller-owned profile material or account key.
        if (this.controller && settings.profileId) throw new SupervisionStartupError('profile_unavailable');
        const factory = this.params.resolveFactory(settings.agentId);
        if (!factory) { this.publish({ state: 'unsupported', sessionId: null, runtimeId: null }); return; }
        const controller = new AbortController();
        this.starting = controller;
        this.publish({ state: 'starting', sessionId: null, runtimeId: null });
        try {
            const handle = await factory({ ...this.params, settings, signal: controller.signal,
                controllerAccountId: this.controller?.accountId, grantCreatedAt: this.controller?.machineGrant?.createdAt,
                onState: state => { if (!controller.signal.aborted && !this.stopped) this.publish(state); } });
            if (controller.signal.aborted || this.stopped || runtimeChoice(settings) !== runtimeChoice(this.desired)) {
                await handle.stop(); return;
            }
            this.active = { settings, controller, handle };
            void handle.finished.then(() => { controller.abort(); }, () => { controller.abort(); });
            handle.setPreferences(this.desired);
        } finally { if (this.starting === controller) this.starting = null; }
    }
}

export async function startSupervisionWorker(params: Omit<SupervisionRuntimeStartParams, 'settings' | 'signal' | 'onState'>): Promise<Readonly<{ stop: () => Promise<void> }>> {
    await bootstrapAccountSettingsContext({ credentials: params.credentials, mode: 'fast' });
    const scopeKey = getActiveAccountSettingsSnapshot()?.scopeKey;
    let publication = Promise.resolve();
    const worker = new SupervisionWorker({ ...params,
        recovery: { root: join(configuration.activeServerDir, 'supervision'), serverUrl: configuration.serverUrl },
        resolveFactory: agentId => { try { return requireCatalogEntry(agentId).createSupervisionRuntime; } catch { return undefined; } },
        publishState: () => {
            publication = publication.catch(() => {}).then(() => params.machine.publishSupervisionState(worker.getState()))
                .catch(error => logger.warn('[supervision] State publication failed', { error: error instanceof Error ? error.name : 'unknown' }));
        },
    });
    await worker.restore();
    params.machine.registerSupervisionStatus(worker.getStateFor, async (settings, source) => {
        await worker.update(settings, source);
        if (!settings.enabled && worker.getState().state !== 'stopped') throw new Error('Supervision stop was not acknowledged');
    }, worker.reconcileGrant, worker.inspection);
    publication = publication.then(() => params.machine.publishSupervisionState(worker.getState()))
        .catch(error => logger.warn('[supervision] Initial state publication failed', { error: error instanceof Error ? error.name : 'unknown' }));
    const update = (raw: unknown) => {
        if (params.machine.managedSupervisionHost) return;
        const parsed = raw === undefined ? { success: true as const, data: DEFAULT_SUPERVISION_SETTINGS_V1 } : SupervisionSettingsV1Schema.safeParse(raw);
        if (!parsed.success) { logger.warn('[supervision] Invalid account preferences; runtime stopped'); void worker.update(DEFAULT_SUPERVISION_SETTINGS_V1); return; }
        void worker.update(parsed.data);
    };
    const unsubscribe = subscribeActiveAccountSettingsSnapshot((_previous, next) => {
        if (next.scopeKey !== scopeKey) { void worker.stop(); return; }
        update(next.settings.supervisionSettingsV1);
    });
    const unsubscribeConnection = params.machine.onConnectionStateChange(state => { worker.setConnected(state.phase === 'online'); });
    update(getActiveAccountSettingsSnapshot()?.settings.supervisionSettingsV1);
    return { stop: async () => { unsubscribe(); unsubscribeConnection(); await worker.stop(); await publication; } };
}
