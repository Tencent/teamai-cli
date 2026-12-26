import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { spawnMock } = vi.hoisted(() => ({ spawnMock: vi.fn() }));

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock,
}));

import { execPluginCommand } from '../local-agent.js';

afterEach(() => vi.unstubAllGlobals());

describe('execPluginCommand', () => {
  it('uses bash for login-shell plugin commands', async () => {
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    const child = new EventEmitter() as EventEmitter & {
      stderr: PassThrough;
      kill: ReturnType<typeof vi.fn>;
      unref: ReturnType<typeof vi.fn>;
    };
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    child.unref = vi.fn();
    spawnMock.mockReturnValue(child);

    const execution = execPluginCommand('printf installed', 1_000);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledOnce());
    child.emit('exit', 0, null);
    await execution;

    expect(spawnMock).toHaveBeenCalledWith(
      'bash',
      ['-lc', 'printf installed'],
      { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true },
    );
  });
});
