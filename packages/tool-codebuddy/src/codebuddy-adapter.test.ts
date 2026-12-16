import { describe, expect, it } from 'vitest';

import { argumentsDisplayText } from './codebuddy-adapter.js';

describe('tool-call argument previews', () => {
  it('does not split a surrogate pair at the preferred-argument boundary', () => {
    const preview = argumentsDisplayText('Bash', { command: `${'a'.repeat(159)}😀tail` });

    expect(preview).toBe(`${'a'.repeat(159)}…`);
  });

  it('keeps an emoji that exactly fits before the preview ellipsis', () => {
    const preview = argumentsDisplayText('Bash', { command: `${'a'.repeat(158)}😀tail` });

    expect(preview).toBe(`${'a'.repeat(158)}😀…`);
  });

  it('does not split a surrogate pair in the serialized-arguments fallback', () => {
    const preview = argumentsDisplayText('Unknown', { items: `${'a'.repeat(149)}😀tail` });

    expect(preview).toBe(`{"items":"${'a'.repeat(149)}…`);
  });
});
