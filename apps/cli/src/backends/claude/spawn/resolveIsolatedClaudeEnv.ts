import { isAbsolute } from 'node:path';

import {
  findConnectedServiceChildSelection,
  readConnectedServiceMaterializedEnvKeysFromEnv,
} from '@/daemon/connectedServices/connectedServiceChildEnvironment';
import { parseExplicitSpawnEnvKeysFromProcessEnv } from '@/daemon/spawn/spawnExplicitEnvKeysMarker';
import { logger } from '@/ui/logger';
import { normalizePathForComparison } from '@/utils/path/normalizePathForComparison';

import { CLAUDE_AUTH_ENV_KEYS, CLAUDE_CONFIG_ENV_KEYS } from '../auth/claudeAuthEnvKeys';
import { readClaudeUserSettings } from '../models/readClaudeUserSettings';
import { resolveClaudeConfigDirOverride } from '../utils/resolveClaudeConfigDirOverride';
import { resolveConfiguredClaudeConfigDir } from '../utils/resolveConfiguredClaudeConfigDir';
import { buildClaudeSubprocessEnv } from './buildClaudeSubprocessEnv';

const modelKeys = [
  'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
] as const;

const identityKeys = new Set<string>([
  ...CLAUDE_AUTH_ENV_KEYS, ...CLAUDE_CONFIG_ENV_KEYS, 'HAPPIER_CLAUDE_CONFIG_DIR',
  'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_PROFILE',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR', 'CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
]);

function selectsIdentity(keys: readonly string[]): boolean {
  return keys.some(key => identityKeys.has(key.toUpperCase()));
}

/** Keep account and endpoint ownership intact before the spawn builder drops provenance markers. */
export async function resolveIsolatedClaudeEnv(params: Readonly<{
  baseEnv: NodeJS.ProcessEnv;
  envOverlay?: Readonly<Record<string, string>>;
  hasSubscriptionRefresh?: boolean;
  signal?: AbortSignal;
}>): Promise<Record<string, string>> {
  const { baseEnv, envOverlay } = params;
  const env = buildClaudeSubprocessEnv({ baseEnv, envOverlay });
  const overlayKeys = Object.keys(envOverlay ?? {});
  const explicitKeys = parseExplicitSpawnEnvKeysFromProcessEnv(baseEnv);
  let selectedKeys: readonly string[] | undefined;
  if (params.hasSubscriptionRefresh) {
    selectedKeys = CLAUDE_CONFIG_ENV_KEYS;
  } else if (findConnectedServiceChildSelection(baseEnv, 'claude-subscription') || findConnectedServiceChildSelection(baseEnv, 'anthropic')) {
    const materialized = readConnectedServiceMaterializedEnvKeysFromEnv(baseEnv);
    // With no materialization marker, preserve only the auth and home allowed by the spawn builder.
    selectedKeys = materialized.length ? materialized : [...CLAUDE_AUTH_ENV_KEYS, ...CLAUDE_CONFIG_ENV_KEYS];
  } else if (selectsIdentity(overlayKeys)) {
    selectedKeys = overlayKeys; // Direct supervisor profile.
  } else if (selectsIdentity(explicitKeys)) {
    selectedKeys = explicitKeys; // Profile applied by the daemon to an ordinary target.
  }
  if (selectedKeys) {
    const owned = new Set(selectedKeys.map(key => key.toUpperCase()));
    for (const key of Object.keys(env)) {
      const normalized = key.toUpperCase();
      if (identityKeys.has(normalized) && !owned.has(normalized)) delete env[key];
    }
    if (owned.has('HAPPIER_CLAUDE_CONFIG_DIR')) {
      const directory = resolveClaudeConfigDirOverride(env);
      if (directory) env.CLAUDE_CONFIG_DIR = directory;
      delete env.HAPPIER_CLAUDE_CONFIG_DIR;
    }
    return env;
  }

  // Neither a project-relative config override nor an explicitly supplied home is a machine trust root.
  if ([...overlayKeys, ...explicitKeys].some(key => /^(HOME|USERPROFILE)$/i.test(key))) return env;
  const { HOME, USERPROFILE, CLAUDE_CONFIG_DIR, HAPPIER_CLAUDE_CONFIG_DIR, ...inherited } = baseEnv;
  if (selectsIdentity(Object.keys(inherited))) return env;
  const claudeConfigDir = resolveConfiguredClaudeConfigDir({ env: { HOME, USERPROFILE } });
  if (!isAbsolute(claudeConfigDir)) return env;
  if ((CLAUDE_CONFIG_DIR || HAPPIER_CLAUDE_CONFIG_DIR)
    && normalizePathForComparison(env.CLAUDE_CONFIG_DIR) !== normalizePathForComparison(claudeConfigDir)) return env;
  const settings = await readClaudeUserSettings({ claudeConfigDir, signal: params.signal }).catch(() => {
    params.signal?.throwIfAborted();
    logger.warnFile('[claude] Isolated launch could not read user settings');
    return null;
  });
  if (!settings) return env;

  // Never attach an endpoint alone to a saved login, or forward a credential without its configured endpoint.
  const source = settings.env;
  const token = source.ANTHROPIC_AUTH_TOKEN?.trim();
  const apiKey = source.ANTHROPIC_API_KEY?.trim();
  if (!token && !apiKey) return env;
  const endpoint = source.ANTHROPIC_BASE_URL?.trim();
  if (endpoint) {
    if (!URL.canParse(endpoint)) return env;
    const url = new URL(endpoint);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return env;
    env.ANTHROPIC_BASE_URL = endpoint;
  }
  if (token) env.ANTHROPIC_AUTH_TOKEN = token;
  else if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
  for (const key of modelKeys) {
    const value = source[key]?.trim();
    if (value && !env[key]) env[key] = value;
  }
  return env;
}
