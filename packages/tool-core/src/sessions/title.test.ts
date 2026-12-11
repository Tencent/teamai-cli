import { describe, expect, it } from 'vitest';

import { cutTitle } from './title.js';

describe('a session title cut to its limit', () => {
  it('does not leave the first half of an emoji', () => {
    expect(cutTitle(`${'a'.repeat(59)}😀`, 60)).toBe('a'.repeat(59));
  });
});
