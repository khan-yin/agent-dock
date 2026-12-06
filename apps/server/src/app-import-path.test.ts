import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, posix, win32 } from 'node:path';
import { loadExternalSessionTranscript } from '@agent-dock/agent-dock-acp-client';
import { buildApp } from './app.js';

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  homedir: vi.fn(),
}));
vi.mock('node:path', async importOriginal => ({
  ...await importOriginal<typeof import('node:path')>(),
  isAbsolute: vi.fn(),
}));
vi.mock('@agent-dock/agent-dock-acp-client', async importOriginal => ({
  ...await importOriginal<typeof import('@agent-dock/agent-dock-acp-client')>(),
  loadExternalSessionTranscript: vi.fn(async () => ({ replayed: true, turns: [] })),
}));
vi.mock('./ssh/hosts.js', async importOriginal => ({
  ...await importOriginal<typeof import('./ssh/hosts.js')>(),
  listSshHosts: () => ({ hosts: [{ alias: 'remote' }] }),
}));

afterEach(() => vi.clearAllMocks());

describe.each(['posix', 'win32'] as const)('session import on %s daemon', platform => {
  it.each(['session', 'full'] as const)('validates the execution target before %s import', async mode => {
    vi.mocked(isAbsolute).mockImplementation((platform === 'win32' ? win32 : posix).isAbsolute);
    const start = vi.fn(async (input: unknown) => ({ id: 'imported', input }));
    const agent = { id: 'codex', name: 'Codex', command: 'codex', args: [], env: {}, cwd: '/repo' };
    const home = await mkdtemp(join(tmpdir(), 'agent-dock-import-path-'));
    vi.mocked(homedir).mockReturnValue(home);
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      app = await buildApp({ listAgents: async () => [agent], start } as any);
      for (const sshHost of [undefined, '   ', ' remote ']) {
        for (const cwd of ['/repo', 'D:\\code', 'd:/code', '\\\\server\\share\\repo', 'D:code', 'relative/path', '~/code']) {
          vi.clearAllMocks();
          const valid = cwd === '/repo' || (platform === 'win32' && !sshHost?.trim() && ['D:\\code', 'd:/code', '\\\\server\\share\\repo'].includes(cwd));
          const response = await app.inject({ method: 'POST', url: '/api/sessions/import', payload: { agentId: 'codex', externalSessionId: 'ext-1', cwd, mode, sshHost } });
          expect(response.statusCode, JSON.stringify({ cwd, sshHost })).toBe(valid ? 200 : 400);
          expect(start).toHaveBeenCalledTimes(valid ? 1 : 0);
          expect(loadExternalSessionTranscript).toHaveBeenCalledTimes(valid && mode === 'full' ? 1 : 0);
          if (valid) expect(start).toHaveBeenCalledWith(expect.objectContaining({ cwd, ...(sshHost?.trim() ? { sshHost: 'remote' } : {}) }));
          else expect(response.json().error.code).toBe('INVALID_IMPORT');
        }
      }
      // Configured cwd uses the same guard when the request omits it.
      agent.cwd = 'D:\\code';
      const response = await app.inject({ method: 'POST', url: '/api/sessions/import', payload: { agentId: 'codex', externalSessionId: 'ext-1', mode } });
      expect(response.statusCode).toBe(platform === 'win32' ? 200 : 400);
    } finally {
      await app?.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
