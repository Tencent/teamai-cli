// -*- coding: utf-8 -*-
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../import-org.js', () => ({
    importFromOrg: vi.fn(async () => {}),
}));

import { importCmd } from '../import.js';
import { importFromOrg } from '../import-org.js';
import { log } from '@teamai/shared/log';

describe('importCmd --max-repos', () => {
    let exitSpy: ReturnType<typeof vi.spyOn>;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.mocked(importFromOrg).mockClear();
        exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        errorSpy = vi.spyOn(log, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('passes a valid --max-repos through as a number', async () => {
        await importCmd({ fromOrg: 'acme', maxRepos: '25' });

        expect(importFromOrg).toHaveBeenCalledWith(expect.objectContaining({ maxRepos: 25 }));
    });

    it('defaults to 200 when --max-repos is not given', async () => {
        await importCmd({ fromOrg: 'acme' });

        expect(importFromOrg).toHaveBeenCalledWith(expect.objectContaining({ maxRepos: 200 }));
    });

    it.each(['abc', '0', '-3', '1.5'])('refuses --max-repos %s instead of passing NaN or a bad cap', async (value) => {
        await importCmd({ fromOrg: 'acme', maxRepos: value });

        expect(importFromOrg).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith('--max-repos must be a positive integer');
        expect(exitSpy).toHaveBeenCalledWith(1);
    });
});

// `import` runs one source per call. Several source flags used to run whichever
// branch came first and ignore the rest without a word, so a script that passed
// two imported only one of them and still exited 0.
describe('importCmd source flags', () => {
    let exitSpy: ReturnType<typeof vi.spyOn>;
    let errorSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        vi.mocked(importFromOrg).mockClear();
        exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
        errorSpy = vi.spyOn(log, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it.each([
        [{ fromOrg: 'acme', fromTools: true }, '--from-org and --from-tools'],
        [{ fromOrg: 'acme', fromIwiki: 'wiki' }, '--from-org and --from-iwiki'],
        [{ fromOrg: 'acme', fromMr: 'https://example.test/pr/1' }, '--from-org and --from-mr'],
    ])('refuses %j instead of importing one source and dropping the rest', async (opts, named) => {
        await importCmd(opts as never);

        expect(importFromOrg).not.toHaveBeenCalled();
        expect(errorSpy).toHaveBeenCalledWith(
            `Pass one source, not ${named}: --dir, --from-repo, --from-repo-list, --from-org, --from-mr, --from-iwiki, or --from-tools.`,
        );
        expect(exitSpy).toHaveBeenCalledWith(1);
    });
});
