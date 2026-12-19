type TranscriptEntry = Readonly<{
    kind: string;
    tool?: Readonly<{ name: string; state: string; result?: unknown }>;
}>;

const commandTools = new Set(['bash', 'execute', 'shell', 'exec_command', 'powershell', 'terminal']);
const originsByTool = new WeakMap<NonNullable<TranscriptEntry['tool']>, readonly string[]>();

function collectText(output: unknown, origins: Set<string>) {
    if (typeof output !== 'string') return;
    const text = output.replace(/\x1b\[[0-9;]*m/g, '');
    for (const match of text.matchAll(/\b(https?):\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(?=$|[\s/?#)])/gi)) {
        const port = Number(match[3]);
        if (port < 1 || port > 65535) continue;
        const host = match[2] === '0.0.0.0' ? '127.0.0.1' : match[2]!.toLowerCase();
        origins.add(`${match[1]!.toLowerCase()}://${host}:${port}`);
    }
}

function originsForCommand(tool: NonNullable<TranscriptEntry['tool']>): readonly string[] {
    const cached = originsByTool.get(tool);
    if (cached) return cached;
    const origins = new Set<string>();
    const result = tool.result;
    collectText(result, origins);
    if (result && typeof result === 'object') {
        if ('stdout' in result) collectText(result.stdout, origins);
        if ('stderr' in result) collectText(result.stderr, origins);
        if ('output' in result) collectText(result.output, origins);
        const content: unknown = Array.isArray(result) ? result : 'content' in result ? result.content : null;
        if (Array.isArray(content)) {
            for (const block of content) {
                if (block?.type === 'text') collectText(block.text, origins);
            }
        }
    }
    const values = Array.from(origins);
    if (tool.state === 'completed') originsByTool.set(tool, values);
    return values;
}

/** Suggestions only: never probe, auto-open, or carry a URL path or query from an untrusted transcript. */
export function readSessionDevServices(messages: readonly TranscriptEntry[]): readonly string[] {
    const origins = new Set<string>();
    for (const { kind, tool } of messages) {
        if (kind !== 'tool-call' || !tool || !commandTools.has(tool.name.toLowerCase())) continue;
        if (tool.state !== 'running' && tool.state !== 'completed') continue;
        for (const url of originsForCommand(tool)) origins.add(url);
    }
    return Array.from(origins);
}
