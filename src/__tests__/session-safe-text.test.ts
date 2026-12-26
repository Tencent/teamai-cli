import { describe, expect, it } from 'vitest';
import { safeText } from '../session-flow/session-cmd-shared.js';

/**
 * `safeText` guards text the team repo carries (`_index.json`, `meta.json`, a title) on its way to a terminal. The repo
 * is not controlled by this machine, so a line break in it would not break a line of its own text: it would add a line
 * that reads as this command's output.
 */
describe('safeText', () => {
  it('keeps a line break from forging a line of output', () => {
    const forged = 'alpha\n  ✓ Pushed 3 sessions to teamai-reports (redacted)';

    expect(safeText(forged)).toBe('alpha   ✓ Pushed 3 sessions to teamai-reports (redacted)');
    expect(safeText(forged)).not.toContain('\n');
    expect(safeText(forged).split('\n')).toHaveLength(1);
  });

  it('keeps a tab, a carriage return and a backspace from moving the cursor or the columns', () => {
    expect(safeText('a\tb\rc\bd')).toBe('a b c d');
  });

  it('removes the escape byte of a CSI sequence rather than printing it', () => {
    expect(safeText('pay\u001b[31mment\u001b[0m')).not.toContain('\u001b');
  });

  it('removes both ends of an OSC sequence, the bell included', () => {
    const text = safeText('title\u001b]0;pwned\u0007after');

    expect(text).not.toContain('\u001b');
    expect(text).not.toContain('\u0007');
  });

  it('leaves ordinary text, including wide and emoji characters, as it was', () => {
    expect(safeText('团队 · 🚀 会话 alpha-1.md')).toBe('团队 · 🚀 会话 alpha-1.md');
  });
});
