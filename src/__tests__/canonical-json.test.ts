import { describe, expect, it } from 'vitest';

import { canonicalJson } from '../utils/canonical-json.js';

describe('canonicalJson', () => {
  it('returns a string for a bare undefined value', () => {
    expect(typeof canonicalJson(undefined)).toBe('string');
    expect(canonicalJson(undefined)).not.toBe(canonicalJson(null));
  });

  it('keeps non-finite numbers apart from null', () => {
    expect(canonicalJson(Number.NaN)).not.toBe(canonicalJson(null));
    expect(canonicalJson(Infinity)).not.toBe(canonicalJson(null));
    expect(canonicalJson(-Infinity)).not.toBe(canonicalJson(null));
  });

  it('keeps negative zero apart from zero', () => {
    expect(canonicalJson(-0)).not.toBe(canonicalJson(0));
  });

  it('sorts object keys and drops undefined fields', () => {
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});
