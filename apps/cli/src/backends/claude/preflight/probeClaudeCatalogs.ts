import { query, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import type {
  PreflightSessionCatalogsRaw,
  PreflightSessionControlsProbeParams,
} from '@/capabilities/probes/preflightSessionControlsProbeAdapterTypes';
import { buildClaudeSubprocessEnv } from '@/backends/claude/spawn/buildClaudeSubprocessEnv';
import { resolveClaudeLaunchSettingsOverlayArg } from '@/backends/claude/utils/resolveClaudeLaunchSettingsOverlay';
import { resolveClaudeSettingSources } from '@/backends/claude/utils/resolveClaudeSettingSources';
import { PushableAsyncIterable } from '@/utils/PushableAsyncIterable';
import { resolveClaudeSessionEnvOverlay } from '../spawn/resolveClaudeSessionEnvOverlay';
import { remainingCatalogProbeMs, withCatalogProbeLifecycle } from '@/capabilities/probes/catalogProbeLifecycle';
import { resolveClaudeSdkProcess } from '../spawn/resolveClaudeSdkProcess';

/** Native initialization advertises slash commands; it does not advertise a typed skill-mention catalog. */
export async function probeClaudeCatalogs(params: PreflightSessionControlsProbeParams): Promise<PreflightSessionCatalogsRaw> {
  const processEnv = params.processEnv ?? process.env;
  const subprocessEnv = buildClaudeSubprocessEnv({
    baseEnv: processEnv,
    envOverlay: resolveClaudeSessionEnvOverlay({ claudeCodeIncludeInNativeHistory: params.accountSettings?.claudeCodeIncludeInNativeHistory }),
  });
  const messages = new PushableAsyncIterable<SDKUserMessage>();
  const abortController = new AbortController();
  const lifecycle: { response: Query | null } = { response: null };
  let signal: AbortSignal | undefined;
  const onAbort = () => abortController.abort(signal?.reason);
  let provider: Awaited<ReturnType<typeof resolveClaudeSdkProcess>> | undefined;
  let cleanupPromise: Promise<void> | undefined;
  const cleanup = () => cleanupPromise ??= (async () => {
    signal?.removeEventListener('abort', onAbort);
    messages.end();
    try {
      lifecycle.response?.close();
    } finally {
      abortController.abort();
      await provider?.close();
    }
  })();
  return await withCatalogProbeLifecycle(params, async (probeLifecycle): Promise<PreflightSessionCatalogsRaw> => {
    signal = probeLifecycle.signal;
    signal.addEventListener('abort', onAbort, { once: true });
    remainingCatalogProbeMs(probeLifecycle);
    provider = await resolveClaudeSdkProcess({ processEnv, subprocessEnv, signal,
      onSpawn: () => params.onNativeCleanup?.(cleanup),
    });
    remainingCatalogProbeMs(probeLifecycle);
    const settings = resolveClaudeLaunchSettingsOverlayArg({
      env: { ...processEnv, ...subprocessEnv }, settingsPath: undefined, launchSettings: {},
      cwd: params.cwd,
    });
    const response = query({
      prompt: messages,
      options: {
        cwd: params.cwd,
        ...provider.options,
        abortController,
        persistSession: false,
        ...(settings ? { extraArgs: { settings } } : {}),
        settingSources: resolveClaudeSettingSources(params.accountSettings ?? {}),
      },
    });
    lifecycle.response = response;
    return { commands: await response.supportedCommands(), skills: null };
  }, cleanup);
}
