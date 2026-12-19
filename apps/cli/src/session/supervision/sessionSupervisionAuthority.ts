import {
    SESSION_SUPERVISION_RPC_METHODS, SessionSupervisionPrepareV1Schema, SessionSupervisionSetV1Schema,
    type SessionSupervisionStateV1, type SocketRpcSupervisionAuthorization,
} from '@happier-dev/protocol/socketRpc';
import { SESSION_RPC_METHODS, RPC_ERROR_CODES } from '@happier-dev/protocol/rpc';
import { RpcError } from '@happier-dev/protocol/rpcErrors';
import { HAPPIER_SESSION_MESSAGE_PROVENANCE_META_KEY, readSessionMessageProvenanceV1 } from '@happier-dev/protocol';
import type { RpcHandlerContext } from '@/api/rpc/types';
import type { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { logger } from '@/ui/logger';
import { isClaudeLocalPermissionBridgeAgentStateRequest, isClaudeUnifiedTerminalDialogChoiceAgentStateRequest } from '@happier-dev/agents';
import { isExecutionRunPermissionRequestId } from '@/agent/executionRuns/runtime/runScopedExecutionPermissionHandler';
import { authorizeFilesystemPath, isWithinResolvedRoot, resolveFilesystemPathForAuthorization } from '@/rpc/handlers/fileSystem/accessPolicy/filesystemPathAuthorization';
import { isFilesystemPathAbsolute } from '@/rpc/handlers/fileSystem/accessPolicy/filesystemAccessPolicy';
import { expandHomeDirPath } from '@/utils/path/expandHomeDirPath';
import { dirname } from 'node:path';
import { isSupervisionPromptId } from './supervisionPrompt';
import { normalizeFilesystemPathForPolicy } from '@/rpc/handlers/fileSystem/accessPolicy/filesystemAccessPolicy';

function record(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** Positive classifications only: shells, wrappers and unfamiliar tools require a person. */
function isOrdinarySupervisionTool(toolName: string, input: unknown, workingDirectory: string | null, protectedRoots: readonly string[]): boolean {
    const args = record(input);
    if (!args) return false;
    if (['Read', 'Glob', 'Grep', 'Edit', 'Write', 'MultiEdit'].includes(toolName)) {
        if (!workingDirectory || !isFilesystemPathAbsolute(workingDirectory)) return false;
        const rawPath = args.file_path ?? args.path;
        if (typeof rawPath !== 'string') return false;
        const expanded = expandHomeDirPath(rawPath);
        // Relative/pathless operations cannot prove which mutable provider cwd they will use.
        if (!isFilesystemPathAbsolute(expanded)) return false;
        const authorized = authorizeFilesystemPath({ targetPath: expanded, defaultDirectory: workingDirectory,
            accessPolicy: { kind: 'restrictedRoots', roots: [workingDirectory] } });
        if (!authorized.valid) return false;
        const physical = resolveFilesystemPathForAuthorization(authorized.resolvedPath, process.platform);
        const segments = physical.toLowerCase().split(/[\\/]/);
        if (segments.some(segment => ['.claude', '.happier', '.git', '.ssh', 'node_modules'].includes(segment) || segment === '.env' || segment.startsWith('.env.'))) return false;
        for (const root of protectedRoots) {
            if (!isFilesystemPathAbsolute(root)) continue;
            const protectedRoot = resolveFilesystemPathForAuthorization(root, process.platform);
            if (isWithinResolvedRoot(physical, protectedRoot, process.platform)
                || (['Glob', 'Grep'].includes(toolName) && isWithinResolvedRoot(protectedRoot, physical, process.platform))) return false;
        }
        return true;
    }
    if (toolName === 'TaskUpdate') return args.status !== 'deleted' && args.status !== 'delete';
    if (toolName === 'ExitPlanMode') return args.allowedPrompts === undefined || (Array.isArray(args.allowedPrompts) && args.allowedPrompts.length === 0);
    if (['Read', 'Glob', 'Grep', 'Edit', 'Write', 'MultiEdit', 'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'AskUserQuestion', 'ExitPlanMode'].includes(toolName)) return true;
    // A shell name can be replaced by aliases/functions, and scripts can hide outward writes.
    // Without an execution-level proof, every shell request remains human-owned.
    return false;
}

export class SessionSupervisionAuthority {
    private grant: Extract<SocketRpcSupervisionAuthorization, { kind: 'supervisor' }> | null = null;
    private executionGuardInstalled = false;
    private prepareIsolation = false;

    get isolationRequested(): boolean { return this.prepareIsolation; }
    private unavailableReason: SessionSupervisionStateV1['unavailableReason'] = 'execution_guard_unavailable';
    private grantRequest = 0;
    private readonly admittedGrants = new WeakMap<SocketRpcSupervisionAuthorization, SocketRpcSupervisionAuthorization>();
    private readonly promptOrigins = new Map<string, SocketRpcSupervisionAuthorization>();
    // The coordinator shares one result object across every waiter and cache hit for this occurrence.
    private readonly approvalOrigins = new WeakMap<object, SocketRpcSupervisionAuthorization>();
    private readonly processing = new Map<string, string>();
    // Once supervision has been enabled, removing a grant cannot turn an already queued
    // supervisor task into an unguarded high-impact command. It does not stop running tools.
    private toolProtectionRequired = false;

    constructor(private readonly sessionId: string, private readonly readAgentState: () => unknown,
        private readonly validateOrigin: (source: SocketRpcSupervisionAuthorization, signal: AbortSignal) => Promise<boolean>,
        private workingDirectory: string | null,
        private readonly protectedRoots: readonly string[] = [],
        private readonly onChanged?: (state: SessionSupervisionStateV1) => void) {}

    private isSupported(): boolean {
        return this.executionGuardInstalled && this.hasProjectDirectory();
    }

    private hasProjectDirectory(): boolean {
        if (!this.workingDirectory || !isFilesystemPathAbsolute(this.workingDirectory)) return false;
        const directory = normalizeFilesystemPathForPolicy(this.workingDirectory);
        return dirname(directory) !== directory;
    }

    markExecutionGuardUnavailable(): void {
        this.executionGuardInstalled = false; this.grant = null; this.processing.clear();
        this.unavailableReason = this.hasProjectDirectory() ? 'untrusted_launch_settings' : 'working_directory_unavailable'; this.onChanged?.(this.getState());
    }

    installExecutionGuard(workingDirectory?: string): () => void {
        if (arguments.length > 0) this.workingDirectory = workingDirectory ?? null;
        if (this.executionGuardInstalled) throw new Error('Supervision execution guard already installed');
        this.executionGuardInstalled = true;
        this.unavailableReason = this.isSupported() ? null : 'working_directory_unavailable';
        this.onChanged?.(this.getState());
        return () => { this.executionGuardInstalled = false; this.grant = null; this.processing.clear(); this.unavailableReason = 'execution_guard_unavailable'; this.onChanged?.(this.getState()); };
    }

    private isCurrentOrigin(source: SocketRpcSupervisionAuthorization): boolean {
        // A second grant to the same runtime is not the grant that admitted this work.
        return this.grant !== null && source === this.grant && this.executionGuardInstalled;
    }

    requiresHumanToolDecision(toolName: string, input: unknown, localId?: string | null): boolean {
        const origin = localId ? this.promptOrigins.get(localId) : undefined;
        return (origin !== undefined && !this.isCurrentOrigin(origin)) || (this.toolProtectionRequired && (toolName === 'ExitPlanMode' || !isOrdinarySupervisionTool(toolName, input, this.workingDirectory, this.protectedRoots)));
    }

    async revalidateGrant(signal: AbortSignal): Promise<void> {
        const grant = this.grant;
        if (!grant) return;
        const current = await this.validateOrigin(grant, signal).catch(() => false);
        if (this.grant === grant && (!current || signal.aborted)) {
            this.grant = null; this.processing.clear(); this.onChanged?.(this.getState());
        }
    }

    private requireFollowUp(text: unknown): void {
        // A follow-up is conversation, not permission to run local slash commands.
        if (typeof text !== 'string' || !text.trim() || text.trimStart().startsWith('/')) this.deny();
    }

    async guardProviderLaunch(localIds: readonly string[], supported: boolean, signal: AbortSignal,
        prompt: Readonly<{ message: string; pendingProviderAction?: string }>): Promise<void> {
        const guarded = localIds.filter(isSupervisionPromptId);
        if (!guarded.length) return;
        this.requireFollowUp(prompt.message);
        if (prompt.pendingProviderAction === 'interrupt_and_send') this.deny();
        await this.revalidateGrant(signal);
        if (!supported || signal.aborted || !this.grant || guarded.some(id => this.promptOrigins.get(id) !== this.grant)) this.deny();
    }

    async validateRequestedGrant(input: unknown, source: SocketRpcSupervisionAuthorization | undefined, signal: AbortSignal): Promise<void> {
        if (source?.kind !== 'account' || signal.aborted) this.deny();
        if (SessionSupervisionPrepareV1Schema.safeParse(input).success) {
            if (this.unavailableReason !== 'untrusted_launch_settings' || this.grant || !this.hasProjectDirectory()) this.deny();
            // This is only a launch preference for this runner. No prompt, interruption or implicit grant.
            this.grantRequest++;
            this.prepareIsolation = true;
            return;
        }
        const parsed = SessionSupervisionSetV1Schema.safeParse(input);
        if (!parsed.success) this.deny();
        const request = ++this.grantRequest;
        if (parsed.data.enabled) {
            const grant = { v: 1 as const, kind: 'supervisor' as const, accountId: source.accountId,
                sessionId: parsed.data.supervisorSessionId, runtimeId: parsed.data.supervisorRuntimeId };
            if (!await this.validateOrigin(grant, signal) || signal.aborted || request !== this.grantRequest) this.deny();
        }
        // Commit synchronously with the final validation so a newer revoke always wins.
        this.setState(input, source);
    }

    recordAcceptedApproval(result: object, source: Extract<SocketRpcSupervisionAuthorization, { kind: 'supervisor' }>): void {
        // An unrecognized RPC source can never equal a locally issued grant.
        this.approvalOrigins.set(result, this.admittedGrants.get(source) ?? source);
    }

    async validateApproval(result: object, signal: AbortSignal): Promise<boolean> {
        const origin = this.approvalOrigins.get(result);
        if (!origin) return true;
        if (signal.aborted || !this.isCurrentOrigin(origin)) return false;
        await this.revalidateGrant(signal);
        return !signal.aborted && this.isCurrentOrigin(origin);
    }

    getState(includeIsolation = false): SessionSupervisionStateV1 {
        return {
            ...(includeIsolation && this.unavailableReason === 'untrusted_launch_settings'
                ? { isolation: this.prepareIsolation ? 'pending' as const : 'available' as const } : {}),
            supported: this.isSupported(), enabled: this.grant !== null,
            unavailableReason: this.unavailableReason,
            supervisorSessionId: this.grant?.sessionId ?? null,
            supervisorRuntimeId: this.grant?.runtimeId ?? null,
            // Only target-accepted, still-live occurrences are projected as processing.
            processingRequestIds: [...this.processing].filter(([id, occurrence]) =>
                record(record(record(this.readAgentState())?.requests)?.[id])?.occurrenceId === occurrence).map(([id]) => id),
        };
    }

    setState(input: unknown, source: SocketRpcSupervisionAuthorization | undefined): SessionSupervisionStateV1 {
        const parsed = SessionSupervisionSetV1Schema.safeParse(input);
        if (!parsed.success || source?.kind !== 'account') this.deny();
        this.grantRequest++;
        this.processing.clear();
        if (!parsed.data.enabled) { this.grant = null; return this.getState(); }
        if (!this.isSupported() || parsed.data.supervisorSessionId === this.sessionId) this.deny();
        this.grant = { v: 1, kind: 'supervisor', accountId: source.accountId,
            sessionId: parsed.data.supervisorSessionId, runtimeId: parsed.data.supervisorRuntimeId };
        this.toolProtectionRequired = true;
        return this.getState();
    }

    authorize = (method: string, input: unknown, source: SocketRpcSupervisionAuthorization): void | (() => void) => {
        if (source.kind !== 'supervisor' || !this.isSupported() || !this.grant
            || source.accountId !== this.grant.accountId || source.sessionId !== this.grant.sessionId
            || source.runtimeId !== this.grant.runtimeId || source.sessionId === this.sessionId) this.deny();
        const args = record(input);
        if (!args) this.deny();
        if (method === SESSION_RPC_METHODS.SESSION_USER_MESSAGE_SEND) {
            this.requireFollowUp(args.text);
            if (Object.keys(args).some(key => !['text', 'localId', 'meta'].includes(key))) this.deny();
            const meta = record(args.meta);
            if (!meta || Object.keys(meta).some(key => key !== HAPPIER_SESSION_MESSAGE_PROVENANCE_META_KEY)) this.deny();
            const provenance = readSessionMessageProvenanceV1(meta);
            if (Object.keys(meta).length && provenance?.sourceSessionId !== source.sessionId) this.deny();
            if (typeof args.localId !== 'string' || !isSupervisionPromptId(args.localId) || this.promptOrigins.has(args.localId)) this.deny();
            this.promptOrigins.set(args.localId, this.grant);
            return;
        }
        if (method !== SESSION_RPC_METHODS.SESSION_PERMISSION_RESPOND_TO_OCCURRENCE_V1
            && method !== SESSION_RPC_METHODS.SESSION_STRUCTURED_QUESTION_RESPOND_V1
            && method !== SESSION_RPC_METHODS.SESSION_USER_ACTION_ANSWER_V1) this.deny();
        if (typeof args.id !== 'string' || typeof args.occurrenceId !== 'string' || !args.occurrenceId) this.deny();
        if (isExecutionRunPermissionRequestId(args.id)) this.deny();
        const pending = record(record(record(this.readAgentState())?.requests)?.[args.id]);
        if (!pending || pending.occurrenceId !== args.occurrenceId || typeof pending.tool !== 'string') this.deny();
        if (isClaudeLocalPermissionBridgeAgentStateRequest(pending) || isClaudeUnifiedTerminalDialogChoiceAgentStateRequest(pending)) this.deny();
        if (!isOrdinarySupervisionTool(pending.tool, pending.arguments, this.workingDirectory, this.protectedRoots)) this.deny();
        for (const field of ['mode', 'allowedTools', 'allowTools', 'updatedPermissions']) if (args[field] !== undefined) this.deny();
        const interactive = pending.tool === 'AskUserQuestion' || pending.tool === 'ExitPlanMode';
        if (method === SESSION_RPC_METHODS.SESSION_PERMISSION_RESPOND_TO_OCCURRENCE_V1
            && (interactive || args.answers !== undefined || args.structuredAnswersV1 !== undefined)) this.deny();
        if (method === SESSION_RPC_METHODS.SESSION_STRUCTURED_QUESTION_RESPOND_V1 && pending.tool !== 'AskUserQuestion') this.deny();
        if (method === SESSION_RPC_METHODS.SESSION_USER_ACTION_ANSWER_V1 && pending.tool !== 'ExitPlanMode') this.deny();
        this.admittedGrants.set(source, this.grant);
        this.processing.set(args.id, args.occurrenceId);
        this.onChanged?.(this.getState());
        return () => { if (this.processing.get(args.id as string) === args.occurrenceId) this.processing.delete(args.id as string); this.onChanged?.(this.getState()); };
    };

    private deny(): never { throw new RpcError('Supervision operation requires current target authorization or human review', RPC_ERROR_CODES.FORBIDDEN); }
}

const authorities = new WeakMap<object, SessionSupervisionAuthority>();
export function getSessionSupervisionAuthority(manager: object): SessionSupervisionAuthority | null {
    return authorities.get(manager) ?? null;
}

export function registerSessionSupervisionAuthority(params: Readonly<{
    manager: RpcHandlerManager; sessionId: string; readAgentState: () => unknown; publish: (state: SessionSupervisionStateV1) => Promise<void>;
    validateOrigin: (source: SocketRpcSupervisionAuthorization, signal: AbortSignal) => Promise<boolean>;
    workingDirectory: string | null;
    protectedRoots?: readonly string[];
}>): void {
    if (authorities.has(params.manager)) throw new Error('Supervision authority already registered');
    let publication = Promise.resolve();
    const publish = () => {
        publication = publication.catch(() => {}).then(() => params.publish(authority.getState()));
        return publication;
    };
    const authority = new SessionSupervisionAuthority(params.sessionId, params.readAgentState, params.validateOrigin, params.workingDirectory, params.protectedRoots, () => {
        void publish().catch(error => logger.warn('[supervision] Target state publication failed', { error: error instanceof Error ? error.name : 'unknown' }));
    });
    authorities.set(params.manager, authority);
    params.manager.setSupervisionAuthority(authority.authorize);
    params.manager.registerHandler(SESSION_SUPERVISION_RPC_METHODS.GET,
        async (_input: unknown, _local?: undefined, context?: RpcHandlerContext) => {
            if (!context) throw new RpcError('Target transport unavailable', RPC_ERROR_CODES.FORBIDDEN);
            await authority.revalidateGrant(context.signal);
            return authority.getState(record(_input)?.includeIsolation === true);
        });
    params.manager.registerHandler(SESSION_SUPERVISION_RPC_METHODS.SET,
        async (input: unknown, _local?: undefined, context?: RpcHandlerContext) => {
            if (!context) throw new RpcError('Target transport unavailable', RPC_ERROR_CODES.FORBIDDEN);
            await authority.validateRequestedGrant(input, context.supervisionAuthorization, context.signal);
            if (record(input)?.prepareIsolation === true) return authority.getState(true);
            await publish();
            return authority.getState();
        });
}
