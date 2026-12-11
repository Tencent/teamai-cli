import { describe, expect, it } from 'vitest';

import { isRenderableText } from './title.js';

describe('text worth rendering as a user message', () => {
  it.each(['42', '42?', '2026-12-11', '3.14'])('keeps the numeric question %s', (text) => {
    expect(isRenderableText(text)).toBe(true);
  });

  it.each(['-', '---', '*', '```', '1.', '2)'])('skips the decoration-only block %s', (text) => {
    expect(isRenderableText(text)).toBe(false);
  });
});
