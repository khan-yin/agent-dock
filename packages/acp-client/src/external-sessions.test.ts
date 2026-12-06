import { describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadExternalSessionTranscript } from './external-sessions.js';

describe('loadExternalSessionTranscript spawn failure handling', () => {
  it('rejects cleanly instead of crashing or hanging when agent cwd does not exist', async () => {
    const missingCwd = join(tmpdir(), `agent-dock-missing-cwd-${Date.now()}-${Math.random().toString(16).slice(2)}`);
    await expect(
      loadExternalSessionTranscript(
        {
          id: 'codex',
          name: 'Codex',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
          protocol: 'acp',
          cwd: missingCwd,
          env: {},
          permissionMode: 'full-trust',
          timeout: 10,
          capabilities: { pause: false, resume: true }
        },
        'ext-1',
        missingCwd,
        { timeoutMs: 2_000 }
      )
    ).rejects.toThrow();
  });
});
