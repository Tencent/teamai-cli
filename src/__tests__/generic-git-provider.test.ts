import { describe, it, expect } from 'vitest';

import { GenericGitProvider } from '../providers/git/index.js';
import { detectProvider, getProvider } from '../providers/registry.js';

// The provider's own behaviour is tested beside it in packages/provider-git. This file covers the app's side: the
// registry detects and constructs it (#1722).
describe('generic Git provider detection', () => {
  it('detects arbitrary HTTPS and SSH hosts', () => {
    expect(detectProvider('https://code.qschou.com/Enterprise/arb-workflow-kit.git')).toBe('git');
    expect(detectProvider('HTTPS://code.qschou.com/Enterprise/arb-workflow-kit.git')).toBe('git');
    expect(detectProvider('git@code.qschou.com:Enterprise/arb-workflow-kit.git')).toBe('git');
    expect(detectProvider('ssh://git@code.qschou.com/Enterprise/arb-workflow-kit.git')).toBe('git');
    expect(detectProvider('https://dev.azure.com/org/project/_git/repo')).toBe('git');
    expect(detectProvider('git@ssh.dev.azure.com:v3/org/project/repo')).toBe('git');
  });

  it('keeps known hosts on their dedicated providers', () => {
    expect(detectProvider('https://github.com/org/repo.git')).toBe('github');
    expect(detectProvider('git@git.woa.com:org/repo.git')).toBe('tgit');
    expect(detectProvider('https://cnb.cool/org/repo.git')).toBe('cnb');
  });

  it('returns a registered generic provider', () => {
    expect(getProvider('git')).toBeInstanceOf(GenericGitProvider);
  });
});
