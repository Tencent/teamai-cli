import { describe, expect, it } from 'vitest';

import { cutTitle } from './title.js';

describe('a session title cut to its limit', () => {
  it('keeps a whole emoji only when both code units fit', () => {
    const exact = 'a'.repeat(58) + '😀';
    expect(cutTitle(exact + 'b', 60)).toBe(exact);
    expect(cutTitle(`${'a'.repeat(59)}😀`, 60)).toBe('a'.repeat(59));
  });
});
