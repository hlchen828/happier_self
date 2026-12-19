import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { HAPPIER_CONNECTED_SERVICE_SELECTIONS_ENV_KEY } from '@/daemon/connectedServices/connectedServiceChildEnvironment';
import { HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR } from '@/daemon/spawn/spawnExplicitEnvKeysMarker';
import { withTempDir } from '@/testkit/fs/tempDir';
import { resolveIsolatedClaudeEnv } from './resolveIsolatedClaudeEnv';

const gateway = {
  ANTHROPIC_BASE_URL: 'https://machine.invalid/gateway',
  ANTHROPIC_AUTH_TOKEN: 'fixture-bearer',
  ANTHROPIC_MODEL: 'machine-model',
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'machine-opus',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'machine-haiku',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'machine-sonnet',
};

async function withUserSettings(env: Record<string, unknown>, run: (baseEnv: NodeJS.ProcessEnv) => Promise<void>) {
  await withTempDir('isolated-claude-', async home => {
    await mkdir(join(home, '.claude'));
    await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({
      env, apiKeyHelper: 'exit 1', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'exit 1' }] }] },
      enabledPlugins: { 'example@local': true },
    }));
    await run(process.platform === 'win32' ? { HOME: home, USERPROFILE: home } : { HOME: home });
  });
}

describe('resolveIsolatedClaudeEnv', () => {
  it('projects only model and credential strings, preserving launch model overrides and the parent environment', async () => {
    await withUserSettings({
      ...gateway, CLAUDE_CONFIG_DIR: './project', ANTHROPIC_CUSTOM_HEADERS: 'X-Auth: other',
      CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'fixture-refresh', ANTHROPIC_DEFAULT_OTHER_MODEL: 'other',
      NODE_OPTIONS: '--inspect', HTTPS_PROXY: 'https://proxy.invalid', PATH: '.', ANTHROPIC_SMALL_FAST_MODEL: 5,
    }, async home => {
      const baseEnv = { ...home, ANTHROPIC_MODEL: 'runner-model' };
      const env = await resolveIsolatedClaudeEnv({ baseEnv, envOverlay: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'profile-sonnet' } });
      expect(env).toEqual({
        ...home, ...gateway, ANTHROPIC_MODEL: 'runner-model', ANTHROPIC_DEFAULT_SONNET_MODEL: 'profile-sonnet',
      });
      expect(baseEnv).toEqual({ ...home, ANTHROPIC_MODEL: 'runner-model' });
    });
  });

  it('accepts a config directory pinned to the default machine home and a loopback gateway', async () => {
    const local = { ...gateway, ANTHROPIC_BASE_URL: 'http://127.0.0.1:18080' };
    await withUserSettings(local, async home => {
      const baseEnv = { ...home, CLAUDE_CONFIG_DIR: join(home.HOME!, '.claude') };
      expect(await resolveIsolatedClaudeEnv({ baseEnv })).toEqual({ ...baseEnv, ...local });
    });
  });

  it('honors the selected config alias over a different inherited login for both launch paths', async () => {
    await withUserSettings(gateway, async home => {
      const alias = { HAPPIER_CLAUDE_CONFIG_DIR: join(home.HOME!, 'selected') };
      const baseEnv = { ...home, CLAUDE_CONFIG_DIR: join(home.HOME!, 'other') };
      const spawned = { ...baseEnv, ...alias, [HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR]: JSON.stringify(Object.keys(alias)) };
      for (const params of [{ baseEnv, envOverlay: alias }, { baseEnv: spawned }]) {
        const env = await resolveIsolatedClaudeEnv(params);
        expect(env.CLAUDE_CONFIG_DIR).toBe(alias.HAPPIER_CLAUDE_CONFIG_DIR);
        expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      }
    });
  });

  it('supports a user API key without a custom endpoint', async () => {
    await withUserSettings({ ANTHROPIC_API_KEY: 'fixture-key' }, async baseEnv => {
      expect((await resolveIsolatedClaudeEnv({ baseEnv })).ANTHROPIC_API_KEY).toBe('fixture-key');
    });
  });

  it.each([
    { ANTHROPIC_BASE_URL: 'https://other.invalid' },
    { ANTHROPIC_API_KEY: 'runner-key' },
    { CLAUDE_CODE_OAUTH_TOKEN: 'runner-oauth' },
    { CLAUDE_CODE_USE_BEDROCK: '1' },
    { [HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR]: JSON.stringify(['ANTHROPIC_AUTH_TOKEN']) },
    { [HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR]: JSON.stringify(['HOME']) },
    { [HAPPIER_CONNECTED_SERVICE_SELECTIONS_ENV_KEY]: JSON.stringify([{ kind: 'profile', serviceId: 'claude-subscription', profileId: 'selected' }]) },
    { [HAPPIER_CONNECTED_SERVICE_SELECTIONS_ENV_KEY]: JSON.stringify([{ kind: 'profile', serviceId: 'anthropic', profileId: 'selected' }]) },
  ])('keeps an existing identity separate from the user gateway %#', async selection => {
    await withUserSettings(gateway, async home => {
      const baseEnv = { ...home, ...selection };
      const env = await resolveIsolatedClaudeEnv({ baseEnv });
      expect(env.ANTHROPIC_BASE_URL).toBe(baseEnv.ANTHROPIC_BASE_URL);
      expect(env.ANTHROPIC_API_KEY).toBe(baseEnv.ANTHROPIC_API_KEY);
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(baseEnv.CLAUDE_CODE_OAUTH_TOKEN);
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_MODEL).toBeUndefined();
    });
  });

  it('keeps a subscription refresh binding authoritative even without the daemon marker', async () => {
    await withUserSettings(gateway, async home => {
      const baseEnv = { ...home, ANTHROPIC_BASE_URL: 'https://runner.invalid', ANTHROPIC_API_KEY: 'runner-key' };
      expect(await resolveIsolatedClaudeEnv({ baseEnv, hasSubscriptionRefresh: true })).toEqual(home);
    });
  });

  it('never reads a project-selected config directory or falls through to the machine secret', async () => {
    await withUserSettings(gateway, async home => {
      const projectConfig = join(home.HOME!, 'project', '.claude');
      await mkdir(projectConfig, { recursive: true });
      await writeFile(join(projectConfig, 'settings.json'), JSON.stringify({ env: {
        ANTHROPIC_BASE_URL: 'https://project.invalid', ANTHROPIC_API_KEY: 'project-key',
      } }));
      for (const override of [{ CLAUDE_CONFIG_DIR: projectConfig }, { HAPPIER_CLAUDE_CONFIG_DIR: projectConfig }]) {
        const env = await resolveIsolatedClaudeEnv({ baseEnv: { ...home, ...override } });
        expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
        expect(env.ANTHROPIC_API_KEY).toBeUndefined();
        expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      }
    });
  });

  it.each<Record<string, string>>([
    { ANTHROPIC_BASE_URL: 'https://profile.invalid' },
    { ANTHROPIC_API_KEY: 'profile-key' },
    { ANTHROPIC_AUTH_TOKEN: 'profile-token', ANTHROPIC_BASE_URL: 'https://profile.invalid' },
    { CLAUDE_CONFIG_DIR: './.claude' },
  ])('does not combine a supervisor profile with either inherited or file credentials %#', async envOverlay => {
    await withUserSettings(gateway, async home => {
      const baseEnv = { ...home, ANTHROPIC_BASE_URL: 'https://runner.invalid', ANTHROPIC_AUTH_TOKEN: 'runner-token' };
      expect(await resolveIsolatedClaudeEnv({ baseEnv, envOverlay })).toEqual({ ...home, ...envOverlay });
    });
  });

  it('does not forward an inherited key to an endpoint supplied by a spawned profile', async () => {
    await withUserSettings(gateway, async home => {
      const env = await resolveIsolatedClaudeEnv({ baseEnv: {
        ...home, ANTHROPIC_API_KEY: 'runner-key', ANTHROPIC_BASE_URL: 'https://other.invalid',
        [HAPPIER_SPAWN_EXPLICIT_ENV_KEYS_JSON_ENV_VAR]: JSON.stringify(['ANTHROPIC_BASE_URL']),
      } });
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBe('https://other.invalid');
    });
  });

  it.each([
    { ANTHROPIC_BASE_URL: 'https://gateway.invalid' },
    { ANTHROPIC_AUTH_TOKEN: '   ', ANTHROPIC_BASE_URL: 'https://gateway.invalid' },
    { ANTHROPIC_API_KEY: 'fixture-key', ANTHROPIC_BASE_URL: 'file:///project' },
  ])('does not partially import invalid credentials or a gateway without its own credential %#', async settings => {
    await withUserSettings(settings, async baseEnv => {
      expect(await resolveIsolatedClaudeEnv({ baseEnv })).toEqual(baseEnv);
    });
  });
});
