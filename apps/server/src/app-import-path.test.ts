import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { loadExternalSessionTranscript } from '@agent-dock/agent-dock-acp-client';
import { buildApp } from './app.js';

vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(),
  homedir: vi.fn(),
}));
vi.mock('node:path', async importOriginal => {
  const actual = await importOriginal<typeof import('node:path')>();
  return {
    ...actual,
    isAbsolute: vi.fn(actual.isAbsolute),
    resolve: vi.fn(actual.resolve),
  };
});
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
    const actualPath = await vi.importActual<typeof import('node:path')>('node:path');
    const platformPath = platform === 'win32' ? win32 : posix;
    const platformHome = platform === 'win32' ? 'C:\\Users\\tester' : '/home/tester';
    const start = vi.fn(async (input: unknown) => ({ id: 'imported', input }));
    const agent = { id: 'codex', name: 'Codex', command: 'codex', args: [], env: {}, cwd: '/repo' };
    const home = await mkdtemp(join(tmpdir(), 'agent-dock-import-path-'));
    vi.mocked(isAbsolute).mockImplementation(actualPath.isAbsolute);
    vi.mocked(resolve).mockImplementation(actualPath.resolve);
    vi.mocked(homedir).mockReturnValue(home);
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      app = await buildApp({ listAgents: async () => [agent], start } as any);
      vi.mocked(isAbsolute).mockImplementation(platformPath.isAbsolute);
      vi.mocked(resolve).mockImplementation((...args) => platformPath.resolve(...args));
      vi.mocked(homedir).mockReturnValue(platformHome);
      for (const sshHost of [undefined, '   ', ' remote ']) {
        const isLocal = !sshHost?.trim();
        for (const cwd of ['/repo', 'D:\\code', 'd:/code', '\\\\server\\share\\repo', 'D:code', 'relative/path', '~', '~/code', '~\\code']) {
          vi.clearAllMocks();
          const isHomeShorthand = cwd === '~' || cwd === '~/code' || cwd === '~\\code';
          const expectedCwd = isLocal && isHomeShorthand
            ? (cwd === '~' ? platformHome : platformPath.resolve(platformHome, 'code'))
            : cwd;
          const valid = cwd === '/repo'
            || (isLocal && isHomeShorthand)
            || (platform === 'win32' && isLocal && ['D:\\code', 'd:/code', '\\\\server\\share\\repo'].includes(cwd));
          const response = await app.inject({ method: 'POST', url: '/api/sessions/import', payload: { agentId: 'codex', externalSessionId: 'ext-1', cwd, mode, sshHost } });
          expect(response.statusCode, JSON.stringify({ cwd, sshHost })).toBe(valid ? 200 : 400);
          expect(start).toHaveBeenCalledTimes(valid ? 1 : 0);
          expect(loadExternalSessionTranscript).toHaveBeenCalledTimes(valid && mode === 'full' ? 1 : 0);
          if (valid) {
            expect(start).toHaveBeenCalledWith(expect.objectContaining({ cwd: expectedCwd, ...(sshHost?.trim() ? { sshHost: 'remote' } : {}) }));
            if (mode === 'full') expect(loadExternalSessionTranscript).toHaveBeenCalledWith(expect.anything(), 'ext-1', expectedCwd, expect.anything());
          } else {
            expect(response.json().error.code).toBe('INVALID_IMPORT');
          }
        }
      }
      // Configured cwd uses the same expansion and platform guard when the request omits it.
      vi.clearAllMocks();
      agent.cwd = '~/code';
      const homeFallback = await app.inject({ method: 'POST', url: '/api/sessions/import', payload: { agentId: 'codex', externalSessionId: 'ext-1', mode } });
      expect(homeFallback.statusCode).toBe(200);
      const expandedHomeCode = platformPath.resolve(platformHome, 'code');
      expect(start).toHaveBeenCalledWith(expect.objectContaining({ cwd: expandedHomeCode }));
      if (mode === 'full') {
        expect(loadExternalSessionTranscript).toHaveBeenCalledWith(
          expect.objectContaining({ cwd: expandedHomeCode }),
          'ext-1',
          expandedHomeCode,
          expect.anything()
        );
      }

      vi.clearAllMocks();
      agent.cwd = 'D:\\code';
      const response = await app.inject({ method: 'POST', url: '/api/sessions/import', payload: { agentId: 'codex', externalSessionId: 'ext-1', mode } });
      expect(response.statusCode).toBe(platform === 'win32' ? 200 : 400);
    } finally {
      vi.mocked(isAbsolute).mockImplementation(actualPath.isAbsolute);
      vi.mocked(resolve).mockImplementation(actualPath.resolve);
      await app?.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe('session sync-external local agent cwd expansion', () => {
  it('expands home-relative configured agent cwd for local sync without altering SSH sync', async () => {
    const actualPath = await vi.importActual<typeof import('node:path')>('node:path');
    const home = await mkdtemp(join(tmpdir(), 'agent-dock-sync-path-'));
    vi.mocked(isAbsolute).mockImplementation(actualPath.isAbsolute);
    vi.mocked(resolve).mockImplementation(actualPath.resolve);
    vi.mocked(homedir).mockReturnValue(home);
    const syncImportedSession = vi.fn(async (id: string, load: (agent: any, session: any) => Promise<any>) => {
      const localAgent = { id: 'codex', name: 'Codex', command: 'codex', args: [], env: {}, cwd: '~/code' };
      const session = id === 'ses_ssh'
        ? { id, cwd: '/remote/repo', sourceId: 'ext-ssh', sshHost: 'remote' }
        : { id, cwd: actualPath.resolve(home, 'code'), sourceId: 'ext-local' };
      return load(localAgent, session);
    });
    let app: Awaited<ReturnType<typeof buildApp>> | undefined;
    try {
      app = await buildApp({ syncImportedSession } as any);

      vi.clearAllMocks();
      const localResp = await app.inject({ method: 'POST', url: '/api/sessions/ses_local/sync-external' });
      expect(localResp.statusCode).toBe(200);
      expect(loadExternalSessionTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ cwd: actualPath.resolve(home, 'code') }),
        'ext-local',
        actualPath.resolve(home, 'code'),
        expect.anything()
      );

      vi.clearAllMocks();
      const sshResp = await app.inject({ method: 'POST', url: '/api/sessions/ses_ssh/sync-external' });
      expect(sshResp.statusCode).toBe(200);
      expect(loadExternalSessionTranscript).toHaveBeenCalledWith(
        expect.objectContaining({ command: 'ssh' }),
        'ext-ssh',
        '/remote/repo',
        expect.anything()
      );
    } finally {
      await app?.close();
      await rm(home, { recursive: true, force: true });
    }
  });
});
