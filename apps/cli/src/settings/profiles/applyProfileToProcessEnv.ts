import { HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR, parseExplicitSpawnEnvKeysFromProcessEnv } from '@/daemon/spawn/spawnExplicitEnvKeysMarker';

export function applyProfileToProcessEnv(params: Readonly<{
  profileId: string;
  envOverlayExpanded: Record<string, string>;
}>): ReadonlyArray<string> {
  process.env.HAPPIER_SESSION_PROFILE_ID = params.profileId;

  const appliedKeys: string[] = [];
  for (const [key, value] of Object.entries(params.envOverlayExpanded)) {
    if (typeof value !== 'string') continue;
    process.env[key] = value;
    appliedKeys.push(key);
  }

  const explicitKeys = new Set([...parseExplicitSpawnEnvKeysFromProcessEnv(process.env), ...appliedKeys]);
  process.env[HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR] = JSON.stringify([...explicitKeys]);
  return appliedKeys;
}

