import { describe, expect, it } from 'vitest';

import { localLinkTargets } from '../utils/markdown-links.js';

describe('localLinkTargets character references', () => {
  it('ignores links in fenced code nested in a blockquote', () => {
    const markdown = '> ```ts\n> [first](missing.md)\n>\n> [example](missing.md)\n> ```\n\n[guide](guide.md)';
    expect(localLinkTargets(markdown)).toEqual(['guide.md']);
    expect(localLinkTargets('> > ~~~\n> > [example](missing.md)\n> [outer](outer.md)')).toEqual(['outer.md']);
    expect(localLinkTargets('> ```\n> [example](missing.md)\n> ```\n> [guide](guide.md)')).toEqual(['guide.md']);
    expect(localLinkTargets('> ```\n> [example](missing.md)\n[guide](guide.md)')).toEqual(['guide.md']);
    expect(localLinkTargets('```\n> ```\n> [example](missing.md)\n```\n[guide](guide.md)')).toEqual(['guide.md']);
    expect(localLinkTargets('<!--\n> ```\n-->\n[guide](guide.md)')).toEqual(['guide.md']);
    expect(localLinkTargets('> ```text `literal`\n> [guide](guide.md)')).toEqual(['guide.md']);
    expect(localLinkTargets('> - ```\n>   [example](missing.md)\n>   ```\n> - [guide](guide.md)')).toEqual(['guide.md']);
    expect(localLinkTargets('> - ```\n>   [example](missing.md)\n> - [guide](guide.md)')).toEqual(['guide.md']);
  });
  it('decodes the named references Markdown destinations use', () => {
    expect(localLinkTargets('[guide](docs/a&amp;b.md)')).toEqual(['docs/a&b.md']);
  });

  it('keeps an unknown reference that names an Object.prototype key as written', () => {
    expect(localLinkTargets('[guide](docs/a&constructor;b.md)')).toEqual(['docs/a&constructor;b.md']);
  });

  it('decodes decimal and hexadecimal destinations before deduplicating links', () => {
    expect(localLinkTargets('[guide](docs/&#131072;.md)\n\n[ref]: docs/&#x20000;.md')).toEqual(['docs/\u{20000}.md']);
  });

  it('replaces zero and out-of-range numeric references without dropping the link', () => {
    expect(localLinkTargets('[guide](docs/&#0;-&#x110000;.md)')).toEqual(['docs/\ufffd-\ufffd.md']);
  });

  it('classifies schemes and strips fragments after decoding numeric references', () => {
    expect(localLinkTargets('[external](https&#58;//example.com/) [guide](docs/guide.md&#35;setup)')).toEqual(['docs/guide.md']);
  });
});

describe('localLinkTargets HTML comment markers', () => {
  it('keeps links after an escaped less-than sign and ignores links inside a real comment', () => {
    expect(localLinkTargets(String.raw`A literal \<!-- [guide](guide.md) --> and <!-- [hidden](hidden.md) -->`)).toEqual(['guide.md']);
    expect(localLinkTargets(String.raw`A slash \\<!-- [hidden](hidden.md) --> then [guide](guide.md)`)).toEqual(['guide.md']);
  });
});
