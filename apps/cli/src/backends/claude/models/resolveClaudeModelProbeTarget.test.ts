import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ConnectedServiceCredentialRecordV1 } from '@happier-dev/protocol';

import type { ConnectedServiceAuthGroupApi, ConnectedServiceCredentialApi } from '@/api/connectedServices/connectedServiceCredentialApi';
import type { Credentials } from '@/persistence';
import { resolveClaudeModelProbeTarget, type ResolveClaudeModelProbeTargetParams } from './resolveClaudeModelProbeTarget';
import { HAPPIER_CONNECTED_SERVICE_SELECTIONS_ENV_KEY, serializeConnectedServiceChildSelections } from '@/daemon/connectedServices/connectedServiceChildEnvironment';
import { HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR } from '@/daemon/spawn/spawnExplicitEnvKeysMarker';
import { applyProfileToProcessEnv } from '@/settings/profiles/applyProfileToProcessEnv';
import { createEnvKeyScope } from '@/testkit/env/envScope';

let nativeConfigDir: string;
beforeEach(async () => { nativeConfigDir = await mkdtemp(join(tmpdir(), 'happier-native-probe-settings-')); });
afterEach(async () => { await rm(nativeConfigDir, { recursive: true, force: true }); });

function resolveTarget(params: ResolveClaudeModelProbeTargetParams) {
  // Every probe gets an isolated native settings home, even for explicit-auth cases.
  return resolveClaudeModelProbeTarget({ ...params, processEnv: { CLAUDE_CONFIG_DIR: nativeConfigDir, ...params.processEnv } });
}

const credentials: Credentials = {
  token: 'account-token',
  encryption: { type: 'legacy', secret: new Uint8Array(32) },
};

function anthropicRecord(token: string): ConnectedServiceCredentialRecordV1 {
  return {
    v: 1,
    serviceId: 'anthropic',
    profileId: 'selected-account',
    kind: 'token',
    token: { token, providerAccountId: null, providerEmail: null, raw: null },
    oauth: null,
    createdAt: 1,
    updatedAt: 1,
    expiresAt: null,
  };
}

describe('resolveClaudeModelProbeTarget', () => {
  it.each([
    { marker: { HAPPIER_SESSION_PROFILE_ID: 'already-materialized-profile',
      [HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR]: JSON.stringify(['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']) } },
    { marker: { [HAPPIER_CONNECTED_SERVICE_SELECTIONS_ENV_KEY]: serializeConnectedServiceChildSelections(new Map([
      ['anthropic', { kind: 'profile', serviceId: 'anthropic', profileId: 'already-materialized-account' }],
    ]))! } },
  ])('does not redirect already-projected runtime authority to native user defaults: $marker', async ({ marker }) => {
    // A URL-only override would leak the runtime credential without replacing its value.
    await writeFile(join(nativeConfigDir, 'settings.json'), JSON.stringify({ env: {
      ANTHROPIC_BASE_URL: 'https://other-native-account.example',
    } }));
    const processEnv = { CLAUDE_CONFIG_DIR: nativeConfigDir, ANTHROPIC_BASE_URL: 'https://selected-runtime.example',
      ANTHROPIC_AUTH_TOKEN: 'selected-runtime-credential', ...marker };
    const result = await resolveTarget({ timeoutMs: 1_000, processEnv });
    expect(result).toMatchObject({ baseUrl: 'https://selected-runtime.example/',
      credential: { kind: 'bearer', value: 'selected-runtime-credential' } });
    expect(processEnv.ANTHROPIC_BASE_URL).toBe('https://selected-runtime.example');
  });

  it.each(['explicit-default', 'runtime-model-only'] as const)('retains native gateway env for a profile without authored auth: %s', async (selection) => {
    await writeFile(join(nativeConfigDir, 'settings.json'), JSON.stringify({ env: {
      ANTHROPIC_BASE_URL: 'https://native-default.example', ANTHROPIC_AUTH_TOKEN: 'native-default-token',
    } }));
    const processEnv = { CLAUDE_CONFIG_DIR: nativeConfigDir, ANTHROPIC_BASE_URL: 'https://inherited.example',
      ANTHROPIC_AUTH_TOKEN: 'inherited-credential',
      ...(selection === 'runtime-model-only' ? { HAPPIER_SESSION_PROFILE_ID: 'prompt-only-profile',
        [HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR]: JSON.stringify(['ANTHROPIC_MODEL']), ANTHROPIC_MODEL: 'gateway-model' } : {}),
    };
    const result = await resolveTarget({ timeoutMs: 1_000, processEnv,
      ...(selection === 'explicit-default' ? { profileId: 'anthropic', credentials, accountSettings: {} } : {}),
    });
    expect(result).toMatchObject({ baseUrl: 'https://native-default.example/',
      credential: { kind: 'bearer', value: 'native-default-token' } });
  });

  it('preserves terminal profile auth through the existing authored-env provenance owner', async () => {
    await writeFile(join(nativeConfigDir, 'settings.json'), JSON.stringify({ env: {
      ANTHROPIC_BASE_URL: 'https://unselected-native.example',
    } }));
    const scope = createEnvKeyScope(['HAPPIER_SESSION_PROFILE_ID', HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR,
      'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']);
    try {
      delete process.env[HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR];
      applyProfileToProcessEnv({ profileId: 'selected-terminal', envOverlayExpanded: {
        ANTHROPIC_BASE_URL: 'https://terminal-selected.example', ANTHROPIC_AUTH_TOKEN: 'terminal-selected-token',
      } });
      const target = await resolveTarget({ timeoutMs: 1_000, processEnv: {
        CLAUDE_CONFIG_DIR: nativeConfigDir, HAPPIER_SESSION_PROFILE_ID: process.env.HAPPIER_SESSION_PROFILE_ID,
        ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
        [HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR]: process.env[HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR],
      } });
      expect(target).toMatchObject({ baseUrl: 'https://terminal-selected.example/',
        credential: { kind: 'bearer', value: 'terminal-selected-token' } });
      expect(JSON.parse(process.env[HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR] ?? '[]')).toEqual(
        expect.arrayContaining(['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN']));
    } finally { scope.restore(); }
  });

  it('uses bearer auth before an API key from the same effective environment', async () => {
    const target = await resolveTarget({ timeoutMs: 5_000,
      processEnv: {
        ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic',
        ANTHROPIC_AUTH_TOKEN: 'gateway-token',
        ANTHROPIC_API_KEY: 'ambient-api-key',
      },
    });

    expect(target).toMatchObject({
      baseUrl: 'https://gateway.example/anthropic',
      credential: { kind: 'bearer', value: 'gateway-token' },
    });
  });

  it('uses the Claude Code apiKeyHelper for a gateway when no auth env is set', async () => {
    const claudeConfigDir = await mkdtemp(join(tmpdir(), 'happier-claude-probe-'));
    try {
      await writeFile(join(claudeConfigDir, 'settings.json'), JSON.stringify({ apiKeyHelper: 'echo helper-key' }));

      const target = await resolveTarget({ timeoutMs: 5_000,
        processEnv: {
          PATH: process.env.PATH,
          CLAUDE_CONFIG_DIR: claudeConfigDir,
          ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic',
        },
      });

      expect(target).toMatchObject({
        baseUrl: 'https://gateway.example/anthropic',
        credential: { kind: 'api_key_helper', value: 'helper-key' },
      });
    } finally {
      await rm(claudeConfigDir, { recursive: true, force: true });
    }
  });

  it('prefers auth env vars over the Claude Code apiKeyHelper', async () => {
    const claudeConfigDir = await mkdtemp(join(tmpdir(), 'happier-claude-probe-'));
    try {
      await writeFile(join(claudeConfigDir, 'settings.json'), JSON.stringify({ apiKeyHelper: 'echo helper-key' }));

      const target = await resolveTarget({ timeoutMs: 5_000,
        processEnv: {
          PATH: process.env.PATH,
          CLAUDE_CONFIG_DIR: claudeConfigDir,
          ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic',
          ANTHROPIC_AUTH_TOKEN: 'gateway-token',
        },
      });

      expect(target?.credential).toEqual({ kind: 'bearer', value: 'gateway-token' });
    } finally {
      await rm(claudeConfigDir, { recursive: true, force: true });
    }
  });

  it.each([
    { env: { ANTHROPIC_API_KEY: 'api-key', CLAUDE_CODE_OAUTH_TOKEN: 'setup-token' }, expected: { kind: 'api_key', value: 'api-key' } },
    { env: { CLAUDE_CODE_OAUTH_TOKEN: 'setup-token' }, expected: { kind: 'api_key_helper', value: 'helper-key' } },
  ])('matches native credential precedence with a configured helper: $env', async ({ env, expected }) => {
    const claudeConfigDir = await mkdtemp(join(tmpdir(), 'happier-claude-precedence-'));
    try {
      await writeFile(join(claudeConfigDir, 'settings.json'), JSON.stringify({ apiKeyHelper: 'echo helper-key' }));
      const target = await resolveTarget({ timeoutMs: 5_000,
        processEnv: { ...process.env, ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_OAUTH_TOKEN: '', ANTHROPIC_API_KEY: '',
          CLAUDE_CONFIG_DIR: claudeConfigDir, ...env },
      });
      expect(target?.credential).toEqual(expected);
    } finally {
      await rm(claudeConfigDir, { recursive: true, force: true });
    }
  });

  it.each(['{ not json', 'null', '[]', '"invalid root"', '{"apiKeyHelper":7}'])('continues native credential precedence when user settings cannot declare a helper: %s', async (settings) => {
    const claudeConfigDir = await mkdtemp(join(tmpdir(), 'happier-claude-invalid-settings-'));
    try {
      await writeFile(join(claudeConfigDir, 'settings.json'), settings);
      await expect(resolveTarget({ timeoutMs: 5_000, processEnv: {
        PATH: process.env.PATH, CLAUDE_CONFIG_DIR: claudeConfigDir, CLAUDE_CODE_OAUTH_TOKEN: 'setup-token',
      } })).resolves.toMatchObject({ credential: { kind: 'bearer', value: 'setup-token' } });
    } finally {
      await rm(claudeConfigDir, { recursive: true, force: true });
    }
  });

  it('does not substitute a setup token when the configured helper fails', async () => {
    const claudeConfigDir = await mkdtemp(join(tmpdir(), 'happier-claude-helper-failure-'));
    try {
      await writeFile(join(claudeConfigDir, 'settings.json'), JSON.stringify({ apiKeyHelper: 'exit 3' }));
      await expect(resolveTarget({ timeoutMs: 5_000, processEnv: {
        PATH: process.env.PATH, CLAUDE_CONFIG_DIR: claudeConfigDir, CLAUDE_CODE_OAUTH_TOKEN: 'other-account',
      } })).resolves.toBeNull();
    } finally {
      await rm(claudeConfigDir, { recursive: true, force: true });
    }
  });

  it('does not execute user settings when the session excludes that settings source', async () => {
    const claudeConfigDir = await mkdtemp(join(tmpdir(), 'happier-claude-helper-sources-'));
    try {
      await writeFile(join(claudeConfigDir, 'settings.json'), JSON.stringify({ apiKeyHelper: 'echo helper-key' }));
      const target = await resolveTarget({ timeoutMs: 5_000,
        accountSettings: { claudeRemoteSettingSourcesV2: [] },
        processEnv: { CLAUDE_CONFIG_DIR: claudeConfigDir, CLAUDE_CODE_OAUTH_TOKEN: 'setup-token' },
      });
      expect(target?.credential).toEqual({ kind: 'bearer', value: 'setup-token' });
      await expect(resolveTarget({ timeoutMs: 5_000,
        accountSettings: { claudeRemoteSettingSourcesV2: [] },
        processEnv: { CLAUDE_CONFIG_DIR: claudeConfigDir, ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic' },
      })).resolves.toBeNull();
    } finally {
      await rm(claudeConfigDir, { recursive: true, force: true });
    }
  });

  it('fails closed on an invalid explicit endpoint', async () => {
    await expect(resolveTarget({ timeoutMs: 5_000,
      processEnv: {
        ANTHROPIC_BASE_URL: 'not a url',
        ANTHROPIC_AUTH_TOKEN: 'must-not-be-rehomed',
      },
    })).resolves.toBeNull();
  });

  it('uses the selected connected Anthropic account instead of ambient auth', async () => {
    await writeFile(join(nativeConfigDir, 'settings.json'), JSON.stringify({ env: {
      ANTHROPIC_BASE_URL: 'https://unselected-native.example', ANTHROPIC_API_KEY: 'unselected-native-key',
    } }));
    const record = anthropicRecord('selected-api-key');
    const api: ConnectedServiceCredentialApi & ConnectedServiceAuthGroupApi = {
      getAccountEncryptionMode: async () => 'plain',
      getConnectedServiceCredentialSealed: async () => null,
      getConnectedServiceCredentialPlain: async () => ({
        content: { t: 'plain', v: record },
        revisionSemantics: 'revisioned',
        credentialRevision: 'csr_abcdefghijklmnopqrstuv',
      }),
      listConnectedServiceAuthGroups: async () => [],
      getConnectedServiceAuthGroup: async () => null,
    };

    const target = await resolveTarget({ timeoutMs: 5_000,
      credentials,
      connectedServices: {
        v: 1,
        bindingsByServiceId: {
          anthropic: {
            source: 'connected',
            selection: 'profile',
            profileId: 'selected-account',
          },
        },
      },
      processEnv: { ANTHROPIC_API_KEY: 'wrong-ambient-key' },
      createCredentialApi: () => api,
    });

    expect(target?.credential).toEqual({ kind: 'api_key', value: 'selected-api-key' });
    expect(target?.baseUrl).toBeNull();
  });

  it('projects a selected built-in gateway profile without mutating ambient auth', async () => {
    await writeFile(join(nativeConfigDir, 'settings.json'), JSON.stringify({ env: {
      ANTHROPIC_BASE_URL: 'https://unselected-native.example', ANTHROPIC_AUTH_TOKEN: 'unselected-native-token',
    } }));
    const target = await resolveTarget({ timeoutMs: 5_000,
      credentials,
      profileId: 'deepseek',
      accountSettings: {},
      processEnv: {
        DEEPSEEK_AUTH_TOKEN: 'deepseek-token',
        ANTHROPIC_API_KEY: 'unrelated-key',
      },
    });

    expect(target).toMatchObject({
      baseUrl: 'https://api.deepseek.com/anthropic',
      credential: { kind: 'bearer', value: 'deepseek-token' },
    });
  });
});
