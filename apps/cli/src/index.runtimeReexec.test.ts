import { afterEach, describe, expect, it, vi } from 'vitest';
import { stripVTControlCharacters } from 'node:util';
import { captureConsoleText } from '@/testkit/logger/captureOutput';

const {
  dispatchCliMock,
  ensureWindowsUtf8CodePageMock,
  initToolTraceIfEnabledMock,
  installAxiosProxySupportMock,
  normalizeCliArgvMock,
  parseCliArgsMock,
  installConsoleWriteErrorGuardsMock,
  shouldInstallConsoleWriteErrorGuardsMock,
  loggerFatalMock,
} = vi.hoisted(() => ({
  dispatchCliMock: vi.fn(async () => undefined),
  ensureWindowsUtf8CodePageMock: vi.fn(),
  initToolTraceIfEnabledMock: vi.fn(),
  installAxiosProxySupportMock: vi.fn(),
  normalizeCliArgvMock: vi.fn((argv: string[]) => argv),
  parseCliArgsMock: vi.fn(() => ({ args: { _: [] }, terminalRuntime: undefined })),
  installConsoleWriteErrorGuardsMock: vi.fn(),
  shouldInstallConsoleWriteErrorGuardsMock: vi.fn(() => true),
  loggerFatalMock: vi.fn(),
}));

vi.mock('@/cli/dispatch', () => ({
  dispatchCli: dispatchCliMock,
}));

vi.mock('@/cli/parseArgs', () => ({
  normalizeCliArgv: normalizeCliArgvMock,
  readCliProcessArgs: () => normalizeCliArgvMock(process.argv.slice(2)),
  parseCliArgs: parseCliArgsMock,
}));

vi.mock('@/agent/tools/trace/toolTrace', () => ({
  initToolTraceIfEnabled: initToolTraceIfEnabledMock,
}));

vi.mock('axios', () => ({
  default: {},
}));

vi.mock('@/utils/proxy/axiosProxy', () => ({
  installAxiosProxySupport: installAxiosProxySupportMock,
}));

vi.mock('@/utils/platform/windows/ensureWindowsUtf8CodePage', () => ({
  ensureWindowsUtf8CodePage: ensureWindowsUtf8CodePageMock,
}));

vi.mock('@/utils/writeConsoleBestEffort', () => ({
  installConsoleWriteErrorGuards: installConsoleWriteErrorGuardsMock,
  shouldInstallConsoleWriteErrorGuards: shouldInstallConsoleWriteErrorGuardsMock,
}));

vi.mock('@/ui/logger', () => ({
  logger: {
    fatal: loggerFatalMock,
  },
}));

describe('CLI startup', () => {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    dispatchCliMock.mockReset();
    dispatchCliMock.mockResolvedValue(undefined);
    ensureWindowsUtf8CodePageMock.mockReset();
    initToolTraceIfEnabledMock.mockReset();
    installAxiosProxySupportMock.mockReset();
    normalizeCliArgvMock.mockReset();
    normalizeCliArgvMock.mockImplementation((argv: string[]) => argv);
    parseCliArgsMock.mockReset();
    parseCliArgsMock.mockReturnValue({ args: { _: [] }, terminalRuntime: undefined });
    installConsoleWriteErrorGuardsMock.mockReset();
    shouldInstallConsoleWriteErrorGuardsMock.mockReset();
    shouldInstallConsoleWriteErrorGuardsMock.mockReturnValue(true);
    loggerFatalMock.mockReset();
    vi.resetModules();
  });

  it('dispatches installed source directly without legacy reexec or updater notices', async () => {
    process.argv = ['node', '/repo/apps/cli/src/index.ts', '--help'];
    await import('./index');
    await vi.waitFor(() => expect(dispatchCliMock).toHaveBeenCalledOnce());
  });

  it('reports startup failures instead of rejecting silently', async () => {
    // The local test env enables DEBUG; exercise the normal user-facing output.
    vi.stubEnv('DEBUG', '');
    const startupError = new Error('startup blew up');
    dispatchCliMock.mockRejectedValue(startupError);
    process.argv = ['node', '/repo/apps/cli/dist/index.mjs', 'install', 'provider', 'codex'];
    const output = captureConsoleText();

    try {
      await import('./index');

      await vi.waitFor(() => {
        expect(output.lines.map(stripVTControlCharacters)).toContain('x startup blew up');
        expect(loggerFatalMock).toHaveBeenCalledWith(startupError);
        expect(process.exitCode).toBe(1);
      });
    } finally {
      output.restore();
      vi.unstubAllEnvs();
    }
  });

  it('skips console stream guard installation when the runtime says not to', async () => {
    shouldInstallConsoleWriteErrorGuardsMock.mockReturnValue(false);
    process.argv = ['node', '/repo/apps/cli/dist/index.mjs', '--help'];

    await import('./index');

    await vi.waitFor(() => {
      expect(shouldInstallConsoleWriteErrorGuardsMock).toHaveBeenCalledOnce();
      expect(installConsoleWriteErrorGuardsMock).not.toHaveBeenCalled();
    });
  });
});
