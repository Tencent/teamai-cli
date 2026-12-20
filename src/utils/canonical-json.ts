/** JSON with object keys sorted and undefined fields left out, so equal values give equal text. */
// oxlint-disable-next-line teamai/no-unknown-parameters -- it serializes any value, as JSON.stringify does; callers hash records of many types
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sorted(value), canonicalReplacer) ?? 'undefined';
}

/**
 * JSON.stringify writes NaN, Infinity and -Infinity as null, and -0 as 0, so
 * distinct values would otherwise share one hash. Name them instead, so each
 * value keeps its own text. Finite numbers, strings, booleans and null pass
 * through unchanged.
 */
// oxlint-disable-next-line teamai/no-unknown-parameters, teamai/no-unknown-returns -- rewrites non-finite numbers for the JSON.stringify walk, as sorted() above walks any value
function canonicalReplacer(_key: string, value: unknown): unknown {
  // oxlint-disable-next-line teamai/no-runtime-typeof -- the walk itself: only numbers are rewritten
  if (typeof value !== 'number') return value;

  return Number.isNaN(value) ? 'NaN'
    : value === Infinity ? 'Infinity'
    : value === -Infinity ? '-Infinity'
    : Object.is(value, -0) ? '-0'
    : value;
}

// oxlint-disable-next-line teamai/no-unknown-parameters, teamai/no-unknown-returns -- walks any value; narrowing it would change persisted hashes (a Date spreads to {})
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);

  // oxlint-disable-next-line teamai/no-runtime-typeof -- the walk itself: only objects are copied with sorted keys
  if (!value || typeof value !== 'object') return value;
  // oxlint-disable-next-line teamai/no-unsafe-dictionary-type, teamai/no-known-value-widening -- the copy of an object of any type, to read its keys
  const record: Record<string, unknown> = { ...value };

  return Object.fromEntries(Object.keys(record).sort().filter((key) => record[key] !== undefined).map((key) => [key, sorted(record[key])]));
}
