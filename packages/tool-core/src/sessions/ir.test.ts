import { expect, it } from 'vitest';
import { toolArgumentsFrom } from './ir.js';

it('preserves array arguments from a transcript as JSON under _raw', () => {
  const args = [{ query: 'a,b' }, ['c', 'd']];

  expect(toolArgumentsFrom(args)).toEqual({ _raw: '[{"query":"a,b"},["c","d"]]' });
  expect(toolArgumentsFrom([])).toEqual({ _raw: '[]' });
  expect(toolArgumentsFrom('[ 1, 2 ]')).toEqual({ _raw: '[ 1, 2 ]' });
});
