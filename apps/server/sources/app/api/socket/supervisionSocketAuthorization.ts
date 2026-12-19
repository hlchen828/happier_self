import type { Server, Socket } from 'socket.io';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { auth, type SupervisorTokenClaims } from '@/app/auth/auth';
import { db } from '@/storage/db';
import { validateCurrentMachineSocket } from '@/app/machines/validateCurrentMachineSocket';
import { readHappierSocketData } from './socketData';
import { readSessionScopedSocketBinding } from './sessionScopedBinding';
import { managedAccountAccess, managedControllerShare, managedMachineAccess } from '@/app/account/managedAccounts/access';
import { inTx, type Tx } from '@/storage/inTx';
import { privateSupervisionSessionTag } from '@happier-dev/protocol/socketRpc';
import { canApprovePermissions, checkSessionAccess, requireAccessLevel } from '@/app/share/accessControl';
import { getMachineScopedRoom, getSupervisorAccountRoom, getSupervisorRuntimeRoom } from '../socketRooms';

const Id = z.string().min(1).refine(value => value.trim() === value);
const ManagedGrantSchema = z.object({ controllerAccountId: Id, grantCreatedAt: z.number().int().nonnegative() }).strict();
const BindSchema = z.union([
    z.object({ sessionId: z.string().min(1) }).strict(),
    ManagedGrantSchema.extend({ sessionId: Id }),
]);
const InspectionSchema = z.object({
    sessionId: Id,
    runtimeId: Id,
    targetSessionIds: z.array(Id).min(1).refine(ids => new Set(ids).size === ids.length),
}).strict();
const ManagedCheckSchema = ManagedGrantSchema.extend({ inspection: InspectionSchema.optional() });

/** Never substitute owner access or a newly issued grant for the controller's original grant. */
async function currentManagedGrant(accountId: string, machineId: string, controllerAccountId: string, grantCreatedAt: number, tx: Tx = db) {
    const access = await managedMachineAccess(controllerAccountId, machineId, tx);
    return access?.status === 'ready' && 'grant' in access && access.grant?.createdAt === grantCreatedAt
        && access.machine.managedIdentityAccountId === accountId && access.machine.accountId === accountId
        && (await managedAccountAccess(accountId, tx)).role === 'machine';
}

/** Read the persisted bindings and all key recipients as sets. Stopped targets remain inspectable. */
async function currentInspection(tx: Tx, accountId: string, machineId: string, controllerAccountId: string, inspection: z.infer<typeof InspectionSchema>) {
    const { sessionId, targetSessionIds } = inspection;
    const sessions = await tx.session.findMany({
        where: { id: { in: [sessionId, ...targetSessionIds] }, accountId, machineId, archivedAt: null, encryptionMode: 'e2ee' },
        select: {
            id: true, tag: true,
            shares: { where: { sharedWithUserId: controllerAccountId, ...managedControllerShare }, select: { id: true } },
        },
    });
    if (sessions.length !== targetSessionIds.length + 1) return false;
    const byId = new Map(sessions.map(session => [session.id, session]));
    if (!byId.get(sessionId)?.tag.startsWith(privateSupervisionSessionTag(controllerAccountId, ''))) return false;
    return targetSessionIds.every(id => {
        const target = byId.get(id);
        // The daemon also checks systemSessionV1 and supervisionSessionV1 inside encrypted metadata.
        return target?.shares.length === 1 && !/^(?:supervision|system)[:-]/.test(target.tag);
    });
}

/** An authenticated daemon may check a grant before binding, but only its own bound runtime may inspect. */
export async function checkManagedSupervision(socket: Socket, userId: string, input: unknown): Promise<
    { ok: true; current: boolean } | { ok: false; error: string }
> {
    const data = readHappierSocketData(socket);
    const { machineId, supervisionRuntime: runtime } = data;
    const parsed = ManagedCheckSchema.safeParse(input);
    if (!parsed.success || !socket.connected || data.supervisor || data.clientType !== 'machine-scoped'
        || !userId || data.userId !== userId || !machineId) return { ok: false, error: 'Forbidden' };
    const { controllerAccountId, grantCreatedAt, inspection } = parsed.data;
    if (inspection && (!runtime || runtime.sessionId !== inspection.sessionId || runtime.runtimeId !== inspection.runtimeId
        || runtime.controllerAccountId !== controllerAccountId || runtime.grantCreatedAt !== grantCreatedAt)) {
        return { ok: true, current: false };
    }
    const current = await inTx(async tx => {
        if (!await currentManagedGrant(userId, machineId, controllerAccountId, grantCreatedAt, tx)) return false;
        return !inspection || currentInspection(tx, userId, machineId, controllerAccountId, inspection);
    });
    return { ok: true, current: current && socket.connected && (!inspection || data.supervisionRuntime === runtime) };
}

/** The runtime is issued by a machine, but actions always execute as its human controller. */
async function currentIssuer(issuer: Pick<Socket, 'data'>, actor: string, machineId: string): Promise<boolean> {
    const data = readHappierSocketData(issuer);
    const runtime = data.supervisionRuntime;
    if (!runtime || !data.userId || data.clientType !== 'machine-scoped' || data.machineId !== machineId
        || (runtime.controllerAccountId ?? data.userId) !== actor) return false;
    const current = runtime.controllerAccountId
        ? runtime.grantCreatedAt !== undefined && await currentManagedGrant(data.userId, machineId, actor, runtime.grantCreatedAt)
        : (await validateCurrentMachineSocket({ accountId: data.userId, machineId })).ok;
    return current && data.supervisionRuntime === runtime;
}
const ValidateSchema = z.object({ accountId: z.string().min(1), sessionId: z.string().min(1), runtimeId: z.string().min(1) }).strict();

/** A target publisher revalidates the actual running daemon instance, not a client role label. */
export async function validateSupervisorReference(io: Server, socket: Socket, input: unknown): Promise<Readonly<{ ok: boolean; current: boolean }>> {
    const data = readHappierSocketData(socket);
    const binding = readSessionScopedSocketBinding(socket);
    const parsed = ValidateSchema.safeParse(input);
    if (!parsed.success || data.supervisor || !binding || data.clientType !== 'session-scoped' || !socket.connected) return { ok: false, current: false };
    const source = parsed.data;
    const access = await checkSessionAccess(source.accountId, binding.sessionId);
    if (!access || !requireAccessLevel(access, 'edit')) return { ok: false, current: false };
    const session = await db.session.findUnique({ where: { id: source.sessionId }, select: { accountId: true, machineId: true } });
    if (!session?.machineId) return { ok: true, current: false };
    if (session.accountId !== source.accountId) {
        // A managed agent has only its machine's E2EE keys. Never admit targets from a different account.
        const target = await db.session.findUnique({ where: { id: binding.sessionId }, select: { machineId: true, accountId: true } });
        if (target?.machineId !== session.machineId || target.accountId !== session.accountId
            || !await canApprovePermissions(source.accountId, binding.sessionId)) return { ok: true, current: false };
    }
    const issuers = await io.in(getMachineScopedRoom(session.accountId, session.machineId)).fetchSockets();
    const issuer = issuers.find(candidate => {
        const issuerData = readHappierSocketData(candidate);
        return issuerData.userId === session.accountId && issuerData.supervisionRuntime?.sessionId === source.sessionId
            && issuerData.supervisionRuntime.runtimeId === source.runtimeId;
    });
    const current = issuer && await currentIssuer(issuer, source.accountId, session.machineId);
    return { ok: true, current: socket.connected && current === true };
}

/** Join revocation rooms first, then close the race with release during authentication. */
export async function attachSupervisorSocket(io: Server, socket: Socket, claims: SupervisorTokenClaims): Promise<void> {
    await socket.join([getSupervisorAccountRoom(claims.accountId), getSupervisorRuntimeRoom(claims.runtimeId)]);
    if (!await isSupervisorRuntimeCurrent(io, claims)) socket.disconnect();
}

/** Invalidate the issuer before disconnecting all callers of this runtime, including other workers. */
export function retireSupervisorRuntime(socket: Socket): void {
    const data = readHappierSocketData(socket);
    const runtime = data.supervisionRuntime;
    if (!runtime) return;
    delete data.supervisionRuntime;
    socket.nsp.in(getSupervisorRuntimeRoom(runtime.runtimeId)).disconnectSockets(false);
}

export function releaseSupervisorRuntime(socket: Socket, input: unknown): Readonly<{ ok: boolean }> {
    const data = readHappierSocketData(socket);
    const parsed = z.object({ sessionId: z.string().min(1), runtimeId: z.string().min(1) }).strict().safeParse(input);
    if (!parsed.success || data.supervisor || data.clientType !== 'machine-scoped' || !socket.connected) return { ok: false };
    if (data.supervisionRuntime?.sessionId === parsed.data.sessionId && data.supervisionRuntime.runtimeId === parsed.data.runtimeId) {
        retireSupervisorRuntime(socket);
    }
    return { ok: true };
}

/** The issuer is the already authenticated, online daemon, never the model socket. */
export async function bindSupervisorRuntime(socket: Socket, input: unknown): Promise<unknown> {
    const data = readHappierSocketData(socket);
    const parsed = BindSchema.safeParse(input);
    if (!parsed.success || data.supervisor || data.clientType !== 'machine-scoped' || !data.userId || !data.machineId || !socket.connected) {
        return { ok: false, error: 'Forbidden' };
    }
    const session = await db.session.findUnique({ where: { id: parsed.data.sessionId }, select: { accountId: true, machineId: true, tag: true } });
    if (session?.accountId !== data.userId || session.machineId !== data.machineId) return { ok: false, error: 'Forbidden' };
    const managed = 'controllerAccountId' in parsed.data ? parsed.data : null;
    const current = managed
        ? session.tag.startsWith(privateSupervisionSessionTag(managed.controllerAccountId, ''))
            && await currentManagedGrant(data.userId, data.machineId, managed.controllerAccountId, managed.grantCreatedAt)
        : (await validateCurrentMachineSocket({ accountId: data.userId, machineId: data.machineId })).ok;
    if (!socket.connected || !current) return { ok: false, error: 'Forbidden' };
    const runtimeId = randomUUID();
    const token = await auth.createSupervisorToken({ accountId: managed?.controllerAccountId ?? data.userId, machineId: data.machineId,
        sessionId: parsed.data.sessionId, runtimeId, issuerSocketId: socket.id });
    if (!socket.connected) return { ok: false, error: 'Forbidden' };
    retireSupervisorRuntime(socket);
    data.supervisionRuntime = { ...parsed.data, runtimeId };
    return { ok: true, token, runtimeId };
}

export async function isSupervisorRuntimeCurrent(io: Server, claims: SupervisorTokenClaims): Promise<boolean> {
    const issuer = (await io.in(claims.issuerSocketId).fetchSockets()).find(candidate => candidate.id === claims.issuerSocketId);
    if (!issuer) return false;
    const data = readHappierSocketData(issuer);
    if (data.supervisionRuntime?.sessionId !== claims.sessionId || data.supervisionRuntime.runtimeId !== claims.runtimeId) return false;
    return currentIssuer(issuer, claims.accountId, claims.machineId);
}
