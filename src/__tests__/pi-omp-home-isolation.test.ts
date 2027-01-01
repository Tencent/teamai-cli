import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildOmpExtensionSource, injectOmpHooks, OMP_HOOK_FILE } from '../omp-hooks.js';
import { buildPiExtensionSource, injectPiHooks, PI_HOOK_FILE } from '../pi-hooks.js';
import { hookAdapterDir } from '../locate.js';
import { envToolHome, movedToolHome, saveToolHomes, toolHome, type Host } from '../tool-home.js';
import { nextToolHomes } from '../tool-home-record.js';

function linuxHost(
  env: Readonly<Record<string, string | undefined>>,
  homes: Readonly<Record<string, string>> = {},
): Host {
  return {
    platform: 'linux',
    path: path.posix,
    home: '/home/m',
    profileHome: '/home/m',
    env,
    toolHomes: Object.keys(homes).length > 0 ? { kind: 'ok', homes } : { kind: 'missing' },
    cwd: () => '/home/m/work',
    exists: async () => true,
    readOpenclawConfig: async () => ({ kind: 'missing' }),
    realpath: async (file) => file,
    readText: async () => null,
    existsNow: () => false,
    readTextNow: () => null,
    userToolRoots: async () => undefined,
  };
}

describe('Pi and OMP home isolation (#2258, #2259)', () => {
  it('ignores PI_CODING_AGENT_DIR when OMP exports it pointing at an OMP agent directory', () => {
    expect(envToolHome('pi', linuxHost({ PI_CODING_AGENT_DIR: '/home/m/.omp/agent' }))).toBeNull();
    expect(envToolHome('pi', linuxHost({ PI_CODING_AGENT_DIR: '~/.omp/agent' }))).toBeNull();
    expect(envToolHome('pi', linuxHost({
      OMP_PROFILE: 'work',
      PI_CODING_AGENT_DIR: '/home/m/.omp/profiles/work/agent',
    }))).toBeNull();
    expect(envToolHome('pi', linuxHost({
      PI_CODING_AGENT_DIR: '/home/m/.omp/profiles/work/agent',
    }))).toBeNull();
    expect(envToolHome('pi', linuxHost({
      PI_CONFIG_DIR: '.omp-custom',
      PI_CODING_AGENT_DIR: '/home/m/.omp-custom/agent',
    }))).toBeNull();
    expect(envToolHome('pi', linuxHost(
      { PI_CODING_AGENT_DIR: '/opt/omp/agent' },
      { omp: '/opt/omp/agent' },
    ))).toBeNull();
  });

  it('still follows PI_CODING_AGENT_DIR when it points at Pi\'s own relocated directory', () => {
    expect(envToolHome('pi', linuxHost({ PI_CODING_AGENT_DIR: '/home/m/work/pi-agent' }))).toEqual({
      dir: '/home/m/work/pi-agent',
      variable: 'PI_CODING_AGENT_DIR',
      kind: 'own',
    });
  });

  it('does not persist OMP\'s agent dir as Pi\'s home in tool-homes.json on init or pull', async () => {
    const host = linuxHost({ PI_CODING_AGENT_DIR: '/home/m/.omp/agent' });

    const onInit = await nextToolHomes({}, host, 'init');
    expect(onInit.homes.pi).toBeUndefined();
    expect(onInit.changes.filter((c) => c.tool === 'pi')).toEqual([]);

    const onPull = await nextToolHomes({}, host, 'pull');
    expect(onPull.homes.pi).toBeUndefined();
    expect(onPull.changes.filter((c) => c.tool === 'pi')).toEqual([]);
  });

  it('ignores a previously persisted OMP path for Pi and clears it on init', async () => {
    const poisoned = { pi: '/home/m/.omp/agent' };
    const cleanShell = linuxHost({}, poisoned);
    const ompShell = linuxHost({ PI_CODING_AGENT_DIR: '/home/m/.omp/agent' }, poisoned);

    expect(movedToolHome('pi', cleanShell)).toBeNull();
    expect(toolHome('pi', cleanShell)).toBe('/home/m/.pi/agent');
    expect(toolHome('pi', ompShell)).toBe('/home/m/.pi/agent');

    const cleaned = await nextToolHomes(poisoned, cleanShell, 'init');
    expect(cleaned.homes.pi).toBeUndefined();
    expect(cleaned.changes).toEqual([
      { tool: 'pi', variable: 'PI_CODING_AGENT_DIR', dir: null, previous: '/home/m/.omp/agent' },
    ]);
  });

  describe('hooks inject writes OMP and Pi extensions to their own directories', () => {
    let tmp: string;
    let fakeHome: string;

    beforeEach(() => {
      tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-pi-omp-')));
      fakeHome = path.join(tmp, 'home');
      fs.mkdirSync(path.join(fakeHome, '.omp', 'agent'), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, '.pi', 'agent'), { recursive: true });
      vi.stubEnv('HOME', fakeHome);
      vi.stubEnv('USERPROFILE', fakeHome);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      fs.rmSync(tmp, { recursive: true, force: true });
    });

    it('keeps OMP and Pi extension files separate even when PI_CODING_AGENT_DIR and tool-homes.json point at ~/.omp/agent', async () => {
      const ompAgent = path.join(fakeHome, '.omp', 'agent');
      const piAgent = path.join(fakeHome, '.pi', 'agent');
      vi.stubEnv('PI_CODING_AGENT_DIR', ompAgent);
      await saveToolHomes({ pi: ompAgent });

      expect(hookAdapterDir('omp-extension')).toBe(path.join(ompAgent, 'extensions'));
      expect(hookAdapterDir('pi-extension')).toBe(path.join(piAgent, 'extensions'));

      await injectOmpHooks();
      await injectPiHooks();

      const ompHookFile = path.join(ompAgent, 'extensions', OMP_HOOK_FILE);
      const piHookFile = path.join(piAgent, 'extensions', PI_HOOK_FILE);
      expect(fs.existsSync(ompHookFile)).toBe(true);
      expect(fs.existsSync(piHookFile)).toBe(true);
      expect(fs.readFileSync(ompHookFile, 'utf8')).toBe(buildOmpExtensionSource());
      expect(fs.readFileSync(piHookFile, 'utf8')).toBe(buildPiExtensionSource());
    });
  });
});
