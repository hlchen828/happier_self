import { redactBugReportSensitiveText, type MemoryContentPolicyV1, type MemoryWindowV1 } from '@happier-dev/protocol';

import { isLocalMemorySession } from './sessionSource';

import type { Credentials } from '@/persistence';
import { resolveSessionEncryptionContextFromCredentials } from '@/session/transport/encryption/sessionEncryptionContext';
import {
  extractMemoryIndexableTranscriptItem,
} from './semanticTranscript/extractMemoryIndexableTranscriptItem';

import type { RawSessionRecord } from '@/session/transport/http/sessionsHttp';
import { fetchSessionById } from '@/session/transport/http/sessionsHttp';
import type { FetchEncryptedTranscriptMessagesPageResult } from '@/session/replay/fetchEncryptedTranscriptMessages';
import { fetchEncryptedTranscriptMessagesPage } from '@/session/replay/fetchEncryptedTranscriptMessages';
import { configuration } from '@/configuration';

export async function getMemoryWindow(params: Readonly<{
  credentials: Credentials;
  sourceMachineId: string;
  sessionId: string;
  seqFrom: number;
  seqTo: number;
  paddingMessages: number;
  contentPolicy?: MemoryContentPolicyV1;
  deps?: Readonly<{
    fetchSessionById: (args: Readonly<{ token: string; sessionId: string }>) => Promise<RawSessionRecord | null>;
    fetchEncryptedTranscriptMessagesPage: (args: Readonly<{
      token: string;
      sessionId: string;
      limit: number;
      afterSeq?: number;
      scope?: 'main' | 'sidechain' | 'all';
    }>) => Promise<FetchEncryptedTranscriptMessagesPageResult>;
  }>;
}>): Promise<MemoryWindowV1> {
  const fetchSession = params.deps?.fetchSessionById ?? fetchSessionById;
  const fetchPage = params.deps?.fetchEncryptedTranscriptMessagesPage ?? fetchEncryptedTranscriptMessagesPage;

  const sessionId = String(params.sessionId ?? '').trim();
  const seqFrom = Math.max(0, Math.trunc(params.seqFrom));
  const seqTo = Math.max(0, Math.trunc(params.seqTo));
  const padding = Math.max(0, Math.trunc(params.paddingMessages));

  const paddedFrom = Math.max(0, seqFrom - padding);
  const paddedTo = seqTo + padding;
  const maxMessages = configuration.memoryMaxTranscriptWindowMessages;
  const requestedMessages = paddedTo >= paddedFrom ? paddedTo - paddedFrom + 1 : 0;

  const effectiveFrom = paddedFrom;
  const effectiveTo = requestedMessages > maxMessages ? Math.max(effectiveFrom, effectiveFrom + maxMessages - 1) : paddedTo;

  const rawSession = await fetchSession({ token: params.credentials.token, sessionId });
  if (!rawSession || rawSession.id !== sessionId || !isLocalMemorySession(rawSession, params.sourceMachineId)) {
    return { v: 1, snippets: [], citations: [] };
  }

  const ctx = resolveSessionEncryptionContextFromCredentials(params.credentials, rawSession);
  const page = await fetchPage({
    token: params.credentials.token,
    sessionId,
    afterSeq: Math.max(0, effectiveFrom - 1),
    limit: Math.max(1, effectiveTo - effectiveFrom + 1),
    scope: 'main',
  });
  // Source deletion or reassignment while the transcript read was in flight must not deliver content.
  const currentSession = await fetchSession({ token: params.credentials.token, sessionId });
  if (!currentSession || currentSession.id !== sessionId || !isLocalMemorySession(currentSession, params.sourceMachineId)) {
    return { v: 1, snippets: [], citations: [] };
  }
  const rows = page.messages.filter((row) => {
    const seq = typeof row.seq === 'number' && Number.isFinite(row.seq) ? Math.trunc(row.seq) : null;
    return seq !== null && seq >= effectiveFrom && seq <= effectiveTo;
  });
  const lines: string[] = [];
  const itemCreatedAtMs: number[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]!;
    const item = extractMemoryIndexableTranscriptItem({
      sessionId,
      row,
      index,
      ctx,
      contentPolicy: params.contentPolicy,
    });
    if (!item) continue;
    const prefix = item.role === 'user' ? 'User' : 'Assistant';
    lines.push(`${prefix}: ${redactBugReportSensitiveText(item.text).trim()}`);
    itemCreatedAtMs.push(item.createdAtMs);
  }

  const createdAtFromMs = itemCreatedAtMs.length > 0 ? itemCreatedAtMs[0]! : 0;
  const createdAtToMs = itemCreatedAtMs.length > 0 ? itemCreatedAtMs[itemCreatedAtMs.length - 1]! : 0;
  const text = lines.join('\n');

  return {
    v: 1,
    snippets: text
      ? [
          {
            sessionId,
            seqFrom: effectiveFrom,
            seqTo: effectiveTo,
            createdAtFromMs,
            createdAtToMs,
            text,
          },
        ]
      : [],
    citations: [{ sessionId, seqFrom, seqTo }],
  };
}
