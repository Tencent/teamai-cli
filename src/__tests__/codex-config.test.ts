import { describe, expect, it } from 'vitest';
import { setTopLevelString } from '../models/codex-config.js';

const tables = '[tui]\nscreen_reader_detection_done = true\n';

describe('setTopLevelString', () => {
  it('keeps a single blank line when several top-level keys are added above a table', () => {
    let source = `# comment\n\n${tables}`;

    for (const key of ['model', 'model_provider', 'model_catalog_json', 'model_reasoning_effort']) {
      source = setTopLevelString(source, key, 'value');
    }

    expect(source).toBe([
      '# comment',
      'model = "value"',
      'model_provider = "value"',
      'model_catalog_json = "value"',
      'model_reasoning_effort = "value"',
      '',
      tables,
    ].join('\n'));
  });

  it('collapses a blank-line gap left above the first table when another key is inserted', () => {
    const source = `model = "kept"\n\n\n\n\n\n\n${tables}`;

    expect(setTopLevelString(source, 'model_provider', 'teamai')).toBe([
      'model = "kept"',
      'model_provider = "teamai"',
      '',
      tables,
    ].join('\n'));
  });

  it('does not add a blank line when an existing key is updated', () => {
    const source = `model = "old"\nmodel_provider = "teamai"\n\n${tables}`;

    expect(setTopLevelString(source, 'model', 'new')).toBe(`model = "new"\nmodel_provider = "teamai"\n\n${tables}`);
  });

  it('closes a stacked gap above the first table when an existing key is updated', () => {
    const source = `model = "old"\n\n\n\n\n\n\n${tables}[profiles.personal]\nmodel = "private"\n\n\n\n[model_providers.personal]\nname = "Mine"\n`;

    expect(setTopLevelString(source, 'model', 'new')).toBe(
      `model = "new"\n\n${tables}[profiles.personal]\nmodel = "private"\n\n\n\n[model_providers.personal]\nname = "Mine"\n`,
    );
  });
});
