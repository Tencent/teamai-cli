import { describe, it, expect, vi } from 'vitest';

vi.mock('@teamai/shared/log', () => ({
  log: {
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    persist: vi.fn(),
  },
}));

let answers: string[] = [];

vi.mock('../utils/prompt.js', () => ({
  isInteractive: () => true,
  askQuestion: vi.fn(() => Promise.resolve(answers.shift() ?? '')),
  askConfirmation: vi.fn(),
  askSelection: vi.fn(),
  closePrompt: vi.fn(),
}));

import { promptForProjectBinding } from '../local-agent.js';

const projects = [
  { id: 100, name: 'alpha' },
  { id: 200, name: 'beta' },
];

describe('promptForProjectBinding (#2282)', () => {
  it.each([
    ['1junk'],
    ['1.5'],
    ['1e0'],
  ])('does not bind a workspace for the malformed selection %j', async (selection) => {
    answers = ['y', selection];

    await expect(promptForProjectBinding('/tmp/ws', projects)).resolves.toBeNull();
  });

  it('still binds a complete decimal selection to the matching project', async () => {
    answers = ['y', '2'];

    await expect(promptForProjectBinding('/tmp/ws', projects)).resolves.toEqual(projects[1]);
  });
});
