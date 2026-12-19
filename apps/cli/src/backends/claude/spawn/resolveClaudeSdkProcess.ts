import { spawn, type ChildProcess } from 'node:child_process';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { resolveWindowsCommandInvocation } from '@happier-dev/cli-common/process';
import { killProcessTree } from '@/agent/runtime/process/killProcessTree';
import { ensureJavaScriptRuntimeExecutable } from '@/runtime/js/ensureJavaScriptRuntimeExecutable';
import { isBun } from '@/utils/runtime';
import { getDefaultClaudeCodePathForAgentSdk, isClaudeAgentSdkJavaScriptEntrypoint } from '../sdk/utils';

/** Non-persistent SDK calls own one child and never inherit the SDK's merged ambient auth. */
export async function resolveClaudeSdkProcess(params: Readonly<{
    processEnv: NodeJS.ProcessEnv;
    subprocessEnv: NodeJS.ProcessEnv;
    signal: AbortSignal;
    onSpawn?: () => void;
}>) {
    const { processEnv, subprocessEnv, signal } = params;
    signal.throwIfAborted();
    const executable = getDefaultClaudeCodePathForAgentSdk(processEnv);
    const needsRuntime = isClaudeAgentSdkJavaScriptEntrypoint(executable);
    const runtime = needsRuntime ? await ensureJavaScriptRuntimeExecutable({ isBunRuntime: isBun(), processEnv }) : null;
    signal.throwIfAborted();
    if (needsRuntime && !runtime) throw new Error('Claude SDK requires a JavaScript runtime');
    let child: ChildProcess | undefined;
    let closed: Promise<void> | undefined;
    const options = {
        pathToClaudeCodeExecutable: executable,
        executable: 'node',
        env: subprocessEnv,
        spawnClaudeCodeProcess: options => {
            signal.throwIfAborted();
            const command = options.command === 'node' ? runtime : options.command;
            if (!command) throw new Error('Claude SDK requested an unavailable JavaScript runtime');
            const invocation = resolveWindowsCommandInvocation({ command, args: options.args, env: subprocessEnv });
            const started = spawn(invocation.command, invocation.args, {
                cwd: options.cwd, env: subprocessEnv, signal: options.signal,
                stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
                ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
            });
            child = started;
            closed = new Promise<void>(resolve => started.once('close', () => resolve()));
            params.onSpawn?.();
            return started;
        },
    } satisfies Options;
    return { options, async close() {
        if (child) await killProcessTree(child);
        await closed;
    } };
}
