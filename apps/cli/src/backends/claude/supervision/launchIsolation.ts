import { resolveClaudeSettingSources } from '../utils/resolveClaudeSettingSources';
import type { EnhancedMode } from '../loop';

/** User/project hooks and plugins can execute outside the provider tool permission path. */
export function isClaudeSupervisionLaunchIsolated(settingSources: readonly string[], plugins: unknown): boolean {
    return settingSources.length === 0 && (plugins === undefined || (Array.isArray(plugins) && plugins.length === 0));
}

export function isClaudeSupervisionModeIsolated(mode: EnhancedMode): boolean {
    let plugins: unknown;
    const raw = mode.claudeRemoteAdvancedOptionsJson?.trim();
    if (raw) {
        try {
            const value: unknown = JSON.parse(raw);
            if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
            plugins = (value as Record<string, unknown>).plugins;
        } catch { return false; }
    }
    return isClaudeSupervisionLaunchIsolated(resolveClaudeSettingSources(mode), plugins);
}

/** Pin isolation for the lifetime of this runner, leaving the user's account defaults intact. */
export function prepareClaudeSupervisionMode(mode: EnhancedMode): EnhancedMode {
    let advanced = mode.claudeRemoteAdvancedOptionsJson;
    if (advanced?.trim()) {
        try {
            const options: unknown = JSON.parse(advanced);
            if (options && typeof options === 'object' && !Array.isArray(options) && 'plugins' in options) {
                delete (options as Record<string, unknown>).plugins;
                advanced = JSON.stringify(options);
            }
        } catch { /* The SDK already ignores malformed options. Admission still rejects them. */ }
    }
    return { ...mode, claudeRemoteSettingSourcesV2: [], claudeRemoteSettingSources: 'none',
        claudeRemoteStrictMcpServerConfig: true, supervisionBuiltInMcpOnly: true, claudeRemoteAdvancedOptionsJson: advanced };
}
