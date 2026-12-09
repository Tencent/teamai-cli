import { describe, expect, it } from 'vitest';

import { localLinkTargets } from '../utils/markdown-links.js';

describe('localLinkTargets character references', () => {
  it('decodes the named references Markdown destinations use', () => {
    expect(localLinkTargets('[guide](docs/a&amp;b.md)')).toEqual(['docs/a&b.md']);
  });

  it('keeps an unknown reference that names an Object.prototype key as written', () => {
    expect(localLinkTargets('[guide](docs/a&constructor;b.md)')).toEqual(['docs/a&constructor;b.md']);
  });
});

describe('localLinkTargets HTML comment markers', () => {
  it('keeps links after an escaped less-than sign and ignores links inside a real comment', () => {
    expect(localLinkTargets(String.raw`A literal \<!-- [guide](guide.md) --> and <!-- [hidden](hidden.md) -->`)).toEqual(['guide.md']);
    expect(localLinkTargets(String.raw`A slash \\<!-- [hidden](hidden.md) --> then [guide](guide.md)`)).toEqual(['guide.md']);
  });
});
