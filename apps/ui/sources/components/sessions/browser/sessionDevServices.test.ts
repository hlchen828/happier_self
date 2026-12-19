import { describe, expect, it } from 'vitest';
import { readSessionDevServices } from './sessionDevServices';

const shell = (result: unknown, name = 'Bash') => ({ kind: 'tool-call' as const, tool: { name, state: 'completed' as const, result } });

describe('development service suggestions from the active transcript', () => {
    it('keeps only unique loopback origins, without credentials, paths, tokens or fragments', () => {
        expect(readSessionDevServices([
            shell({ stdout: '\u001b[32mLocal:\u001b[0m http://localhost:5173/auth?token=private\nhttp://localhost:5173/path' }),
            shell([{ type: 'text', text: 'Listening on https://127.0.0.1:3000/#key' }], 'Shell'),
            shell({ output: 'http://[::1]:8000/ http://0.0.0.0:3001/' }),
        ])).toEqual(['http://localhost:5173', 'https://127.0.0.1:3000', 'http://[::1]:8000', 'http://127.0.0.1:3001']);
    });
    it('does not suggest user-provided links, files, failed commands or misleading hosts', () => {
        expect(readSessionDevServices([
            { kind: 'user-text' }, shell('http://localhost:8080/', 'Read'),
            { kind: 'tool-call', tool: { state: 'error', name: 'Bash', result: 'http://localhost:7000' } },
            shell('http://localhost:3000.evil https://localhost:3@evil.com http://localhost:65536 http://localhost:0 http://localhost:3000x https://user:pass@localhost:4000'),
        ])).toEqual([]);
    });
});
