import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { logger } from '@/ui/logger';

export type ClaudeModelUserSettings = Readonly<{
  env: Readonly<Record<string, string>>;
  apiKeyHelper: unknown;
}>;

/** Only the already-selected user configuration; never discover or execute project settings. */
export async function readClaudeUserSettings(params: Readonly<{
  claudeConfigDir: string;
  signal?: AbortSignal;
}>): Promise<ClaudeModelUserSettings> {
  const absent: ClaudeModelUserSettings = { env: {}, apiKeyHelper: undefined };
  let settings: unknown;
  try {
    settings = JSON.parse(await readFile(join(params.claudeConfigDir, 'settings.json'), {
      encoding: 'utf8', signal: params.signal,
    }));
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return absent;
    if (error instanceof SyntaxError) {
      logger.warnFile('[claude-models] Invalid user settings JSON; native model settings skipped');
      return absent;
    }
    throw error;
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    logger.warnFile('[claude-models] Invalid user settings root; native model settings skipped');
    return absent;
  }
  const record = settings as Record<string, unknown>;
  const env = record.env;
  return {
    apiKeyHelper: record.apiKeyHelper,
    env: env && typeof env === 'object' && !Array.isArray(env)
      ? Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      : {},
  };
}
