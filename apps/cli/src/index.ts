#!/usr/bin/env node

/**
 * CLI entry point for happier command
 *
 * Simple argument parsing without any CLI framework dependencies
 */

import { dispatchCli } from '@/cli/dispatch';
import { readCliProcessArgs, parseCliArgs } from '@/cli/parseArgs';
import { initToolTraceIfEnabled } from '@/agent/tools/trace/toolTrace';
import axios from 'axios';
import { installAxiosProxySupport } from '@/utils/proxy/axiosProxy';
import { ensureWindowsUtf8CodePage } from '@/utils/platform/windows/ensureWindowsUtf8CodePage';
import { installConsoleWriteErrorGuards, shouldInstallConsoleWriteErrorGuards } from '@/utils/writeConsoleBestEffort';
import { logger } from '@/ui/logger';
import { applyStackSessionPriority } from '@/utils/process/applyStackSessionPriority';
import { fail } from '@happier-dev/cli-common/output';

async function main() {
  applyStackSessionPriority();
  // Best-effort Windows console hardening for Unicode output (workaround for upstream reports of mojibake when
  // launching via npm-generated wrappers). Opt-out via HAPPIER_WINDOWS_UTF8_CODEPAGE=0.
  ensureWindowsUtf8CodePage();
  if (shouldInstallConsoleWriteErrorGuards({ processVersions: process.versions })) {
    installConsoleWriteErrorGuards();
  }
  initToolTraceIfEnabled();
  installAxiosProxySupport({ axios, env: process.env });
  const normalizedArgv = readCliProcessArgs();
  const { args, terminalRuntime } = parseCliArgs(normalizedArgv);
  await dispatchCli({ args, terminalRuntime, rawArgv: process.argv });
}

if (process.env.HAPPIER_CLI_DIST_INTEGRITY_PROBE !== '1') {
  void main().catch((error) => {
    logger.fatal(error);
    console.error(fail(error instanceof Error ? error.message : 'Unknown error'));
    if (process.env.DEBUG) {
      console.error(error);
    }
    process.exitCode = 1;
  });
}
