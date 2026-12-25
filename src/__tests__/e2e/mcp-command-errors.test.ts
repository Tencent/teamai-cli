import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { entryHash, museEntryHash } from '../../resources/mcp-format.js';

const CLI = fileURLToPath(new URL('../../../dist/index.js', import.meta.url));
const sandboxes: string[] = [];

afterEach(() => {
  for (const dir of sandboxes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function runCLI(home: string, args: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, 'mcp', ...args], {
      cwd: home,
      env: {
        ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), FORCE_COLOR: '0',
        LOCALAPPDATA: path.join(home, 'AppData', 'Local'), APPDATA: path.join(home, 'AppData', 'Roaming'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, output }));
  });
}

describe.each([
  { label: 'claude', tool: 'claude', initial: '' },
  { label: 'codex', tool: 'codex', initial: '' },
  { label: 'codex with a UTF-8 BOM and CRLF', tool: 'codex', initial: '\uFEFF# member settings\r\nmodel = "gpt-5"\r\n' },
])('MCP command failures for $label (real CLI)', ({ tool, initial: initialConfig }) => {
  it.each(['inject', 'remove'])('%s reports partial failure, preserves the broken config and retries after repair', async (command) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-mcp-command-errors-'));
    sandboxes.push(home);
    // No fixture may inherit the contributor checkout as its git root.
    execFileSync('git', ['init', '-q', home]);
    const dataHome = path.join(home, '.teamai');
    const repo = path.join(dataHome, 'team-repo');
    fs.mkdirSync(path.join(repo, 'mcp'), { recursive: true });
    fs.mkdirSync(path.join(home, `.${tool}`), { recursive: true });
    fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'teamai.yaml'), 'team: mcp-errors\nrepo: https://example.com/mcp-errors.git\nprovider: git\n');
    const definition = (url: string) => `servers:\n  - name: team-mcp\n    transport: http\n    url: ${url}\n    tools: [${tool}, cursor]\n`;
    fs.writeFileSync(path.join(repo, 'mcp', 'mcp.yaml'), definition('https://example.com/original'));
    fs.writeFileSync(path.join(dataHome, 'config.yaml'), [
      'repo:', `  localPath: ${repo}`, '  remote: https://example.com/mcp-errors.git',
      'username: e2e-user', 'scope: user', `enabledAgents: [${tool}, cursor]`,
    ].join('\n'));
    const toolConfig = tool === 'claude' ? path.join(home, '.claude.json') : path.join(home, '.codex', 'config.toml');
    const cursor = path.join(home, '.cursor', 'mcp.json');
    const manifest = path.join(dataHome, 'managed-mcp.json');
    if (initialConfig) {
      fs.writeFileSync(toolConfig, initialConfig);
      const preview = await runCLI(home, ['inject', '--dry-run']);
      expect(preview.code, preview.output).toBe(0);
      expect(fs.readFileSync(toolConfig, 'utf8')).toBe(initialConfig);
      expect(fs.existsSync(manifest)).toBe(false);
    }

    const initial = await runCLI(home, ['inject']);
    expect(initial.code, initial.output).toBe(0);
    const repaired = fs.readFileSync(toolConfig, 'utf8');
    expect(repaired.startsWith(initialConfig)).toBe(true);
    const recordsBefore = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    expect(recordsBefore[tool]).toEqual([expect.objectContaining({ name: 'team-mcp' })]);
    const broken = tool === 'claude' ? '{ "mcpServers": {' : 'model = [\n' + repaired;
    fs.writeFileSync(toolConfig, broken);
    if (command === 'inject') fs.writeFileSync(path.join(repo, 'mcp', 'mcp.yaml'), definition('https://example.com/updated'));

    const cursorBefore = fs.readFileSync(cursor);
    const manifestBefore = fs.readFileSync(manifest);
    const preview = await runCLI(home, [command, '--dry-run']);
    expect(preview.code, preview.output).toBe(1);
    expect(preview.output).toContain('incomplete');
    expect(fs.readFileSync(cursor)).toEqual(cursorBefore);
    expect(fs.readFileSync(manifest)).toEqual(manifestBefore);
    expect(fs.readFileSync(toolConfig, 'utf8')).toBe(broken);

    const partial = await runCLI(home, [command]);
    expect(partial.code, partial.output).toBe(1);
    expect(partial.output).toContain(`teamai mcp ${command}`);
    expect(partial.output).toContain('cursor/team-mcp');
    expect(partial.output).not.toContain(command === 'inject' ? 'MCP servers updated.' : 'teamai-managed MCP servers removed.');
    expect(fs.readFileSync(toolConfig, 'utf8')).toBe(broken);
    expect(JSON.parse(fs.readFileSync(manifest, 'utf8'))[tool]).toEqual(recordsBefore[tool]);
    const cursorServer = JSON.parse(fs.readFileSync(cursor, 'utf8')).mcpServers['team-mcp'];
    if (command === 'inject') expect(cursorServer.url).toBe('https://example.com/updated');
    else expect(cursorServer).toBeUndefined();

    const unchanged = await runCLI(home, [command]);
    expect(unchanged.code, unchanged.output).toBe(1);
    expect(unchanged.output).not.toContain(command === 'inject' ? 'Already up to date.' : 'Nothing to remove.');

    fs.writeFileSync(toolConfig, repaired);
    const retried = await runCLI(home, [command]);
    expect(retried.code, retried.output).toBe(0);
    const content = fs.readFileSync(toolConfig, 'utf8');
    expect(content.startsWith(initialConfig)).toBe(true);
    const servers = tool === 'claude' ? JSON.parse(content).mcpServers : parseToml(content.replace(/^\uFEFF/, '')).mcp_servers;
    if (command === 'inject') expect(servers['team-mcp'].url).toBe('https://example.com/updated');
    else expect(servers?.['team-mcp']).toBeUndefined();
  });
});

describe('removing a Codex MCP server (real CLI)', () => {
  it.each(['remove', 'inject'])('%s keeps the member\'s multiline instructions and other servers', async (command) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-codex-mcp-whitespace-'));
    sandboxes.push(home);
    execFileSync('git', ['init', '-q', home]);
    const dataHome = path.join(home, '.teamai');
    const repo = path.join(dataHome, 'team-repo');
    const file = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(path.join(repo, 'mcp'), { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(repo, 'teamai.yaml'), 'team: mcp-test\nrepo: https://example.com/team.git\nprovider: git\n');
    const definitions = path.join(repo, 'mcp', 'mcp.yaml');
    fs.writeFileSync(definitions, 'servers:\n  - name: team-mcp\n    transport: http\n    url: https://example.com/mcp\n    tools: [codex]\n');
    fs.writeFileSync(path.join(dataHome, 'config.yaml'), [
      'repo:', `  localPath: ${repo}`, '  remote: https://example.com/team.git',
      'username: e2e-user', 'scope: user', 'enabledAgents: [codex]',
    ].join('\n'));
    const original = 'developer_instructions = """first\n\n\nlast"""\n\n[mcp_servers.personal]\ncommand = "member-server"\n\n';
    fs.writeFileSync(file, original);

    const injected = await runCLI(home, ['inject']);
    expect(injected.code, injected.output).toBe(0);
    const installed = fs.readFileSync(file, 'utf8');
    expect(parseToml(installed)).toMatchObject({ mcp_servers: { 'team-mcp': { url: 'https://example.com/mcp' } } });
    if (command === 'inject') fs.writeFileSync(definitions, 'servers: []\n');

    const removed = await runCLI(home, [command]);
    expect(removed.code, removed.output).toBe(0);
    expect(removed.output).toMatch(/removed\s+codex\/team-mcp/);
    const result = fs.readFileSync(file, 'utf8');
    expect(result).toBe(original);
    expect(parseToml(result)).toMatchObject({
      developer_instructions: 'first\n\n\nlast',
      mcp_servers: { personal: { command: 'member-server' } },
    });
  });
});

describe('Muse MCP listing (real CLI)', () => {
  it('reports a normalized managed entry and omits a same-name replacement', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-muse-mcp-list-'));
    sandboxes.push(home);
    execFileSync('git', ['init', '-q', home]);
    const dataHome = path.join(home, '.teamai');
    const repo = path.join(dataHome, 'team-repo');
    const settingsPath = path.join(home, '.config', 'muse', 'settings.json');
    const manifestPath = path.join(dataHome, 'managed-mcp.json');

    fs.mkdirSync(path.join(repo, 'mcp'), { recursive: true });
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, '{"schema_version":1}\n');
    fs.writeFileSync(path.join(repo, 'teamai.yaml'), 'team: mcp-test\nrepo: https://example.com/team.git\nprovider: git\n');
    fs.writeFileSync(path.join(repo, 'mcp', 'mcp.yaml'), 'servers:\n  - name: team-mcp\n    transport: stdio\n    command: node\n    args: [team-server.mjs]\n    tools: [muse]\n');
    fs.writeFileSync(path.join(dataHome, 'config.yaml'), [
      'repo:', `  localPath: ${repo}`, '  remote: https://example.com/team.git',
      'username: e2e-user', 'scope: user', 'enabledAgents: [muse]',
    ].join('\n'));

    const injected = await runCLI(home, ['inject']);
    expect(injected.code, injected.output).toBe(0);
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    expect(settings.mcpServers['team-mcp']).toMatchObject({ type: 'stdio', command: 'node', args: ['team-server.mjs'] });
    const manifest = fs.readFileSync(manifestPath, 'utf8');
    const [record] = JSON.parse(manifest).muse;
    expect(record).toMatchObject({ name: 'team-mcp', valueHash: expect.any(String) });

    const entry = { args: ['team-server.mjs'], command: 'node' };
    expect(entryHash(entry)).not.toBe(record.hash);
    expect(museEntryHash(entry)).toBe(record.valueHash);
    settings.mcpServers['team-mcp'] = entry;
    const normalized = JSON.stringify(settings);
    fs.writeFileSync(settingsPath, normalized);

    const listed = await runCLI(home, ['list']);
    expect(listed.code, listed.output).toBe(0);
    expect(listed.output).toContain('installed: muse');
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(normalized);

    settings.mcpServers['team-mcp'] = { ...entry, args: ['personal-server.mjs'] };
    const replacement = JSON.stringify(settings);
    fs.writeFileSync(settingsPath, replacement);

    const replaced = await runCLI(home, ['list']);
    expect(replaced.code, replaced.output).toBe(0);
    expect(replaced.output).toContain('installed: (none)');
    expect(fs.readFileSync(settingsPath, 'utf8')).toBe(replacement);
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(manifest);
  });
});

describe('Codex TOML table boundaries (real CLI)', () => {
  function fixture(): { home: string; file: string; definitions: string } {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'teamai-codex-mcp-indent-'));
    sandboxes.push(home);
    execFileSync('git', ['init', '-q', home]);
    const dataHome = path.join(home, '.teamai');
    const repo = path.join(dataHome, 'team-repo');
    const file = path.join(home, '.codex', 'config.toml');
    const definitions = path.join(repo, 'mcp', 'mcp.yaml');
    fs.mkdirSync(path.dirname(definitions), { recursive: true });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(path.join(repo, 'teamai.yaml'), 'team: mcp-test\nrepo: https://example.com/team.git\nprovider: git\n');
    fs.writeFileSync(definitions, 'servers:\n  - name: team-mcp\n    transport: http\n    url: https://example.com/mcp\n    tools: [codex]\n');
    fs.writeFileSync(path.join(dataHome, 'config.yaml'), [
      'repo:', `  localPath: ${repo}`, '  remote: https://example.com/team.git',
      'username: e2e-user', 'scope: user', 'enabledAgents: [codex]',
    ].join('\n'));
    return { home, file, definitions };
  }

  it('keeps an indented personal server with the same name', async () => {
    const { home, file } = fixture();
    const original = '\t[mcp_servers.team-mcp]\ncommand = "personal-server"\n';
    fs.writeFileSync(file, original);

    const result = await runCLI(home, ['inject']);

    expect(result.code, result.output).toBe(0);
    expect(result.output).toMatch(/skipped\s+codex\/team-mcp/);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(parseToml(original)).toMatchObject({ mcp_servers: { 'team-mcp': { command: 'personal-server' } } });
  });

  it('reports the team server only while its recorded entry remains installed', async () => {
    const { home, file } = fixture();
    const injected = await runCLI(home, ['inject']);
    expect(injected.code, injected.output).toBe(0);
    const manifestPath = path.join(home, '.teamai', 'managed-mcp.json');
    const manifest = fs.readFileSync(manifestPath);

    const installed = await runCLI(home, ['list']);
    expect(installed.code, installed.output).toBe(0);
    expect(installed.output).toContain('installed: codex');

    const personal = '[mcp_servers.team-mcp]\nurl = "https://example.com/personal"\n';
    fs.writeFileSync(file, personal);
    const replaced = await runCLI(home, ['list']);

    expect(replaced.code, replaced.output).toBe(0);
    expect(replaced.output).toContain('installed: (none)');
    expect(fs.readFileSync(file, 'utf8')).toBe(personal);
    expect(fs.readFileSync(manifestPath)).toEqual(manifest);
  });

  it.each([false, true])('rejects an edit that would extend an inline MCP table (dry run: %s)', async (dryRun) => {
    const { home, file } = fixture();
    const original = 'mcp_servers = { personal = { command = "personal-server" } }\n';
    const manifest = path.join(home, '.teamai', 'managed-mcp.json');
    fs.writeFileSync(file, original);

    const result = await runCLI(home, dryRun ? ['inject', '--dry-run'] : ['inject']);

    expect(result.code, result.output).toBe(1);
    expect(result.output).toContain('would produce invalid TOML');
    expect(result.output).not.toMatch(/added\s+codex\/team-mcp/);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);
    expect(fs.existsSync(manifest)).toBe(false);
  });

  it.each(['"mcp_servers"', "'mcp_servers'"])('keeps a personal server under %s, replaces it only with --force and removes the managed copy', async (root) => {
    const { home, file } = fixture();
    const before = '# member settings\r\nmodel = "gpt-5"\r\n\r\n';
    const personal = '# another server\r\n[\'mcp_servers\'.personal]\r\ncommand = "member-server"\r\n';
    const original = before + `[ ${root} . 'team-mcp' ]\r\ncommand = "personal-server"\r\n[mcp_servers.team-mcp.env]\r\nOLD = "1"\r\n\r\n` + personal;
    fs.writeFileSync(file, original);

    const kept = await runCLI(home, ['inject']);
    expect(kept.code, kept.output).toBe(0);
    expect(kept.output).toMatch(/skipped\s+codex\/team-mcp/);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);

    const preview = await runCLI(home, ['inject', '--force', '--dry-run']);
    expect(preview.code, preview.output).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(original);

    const replaced = await runCLI(home, ['inject', '--force']);
    expect(replaced.code, replaced.output).toBe(0);
    expect(replaced.output).toMatch(/updated\s+codex\/team-mcp/);
    const installed = fs.readFileSync(file, 'utf8');
    expect(installed.startsWith(before)).toBe(true);
    expect(installed.endsWith(personal)).toBe(true);
    expect(parseToml(installed).mcp_servers).toEqual({ 'team-mcp': { url: 'https://example.com/mcp' }, personal: { command: 'member-server' } });

    const repeated = await runCLI(home, ['inject']);
    expect(repeated.code, repeated.output).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(installed);

    const removed = await runCLI(home, ['remove']);
    expect(removed.code, removed.output).toBe(0);
    expect(removed.output).toMatch(/removed\s+codex\/team-mcp/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before + personal);
  });

  it.each(['', '  '])('keeps an example with indent %j in instructions when adding and updating a server', async (indent) => {
    const { home, file, definitions } = fixture();
    const instructions = `developer_instructions = """\nExample:\n${indent}[mcp_servers.team-mcp]\n${indent}command = "sample"\n"""\n\n`;
    fs.writeFileSync(file, instructions);

    const installed = await runCLI(home, ['inject']);
    expect(installed.code, installed.output).toBe(0);
    fs.writeFileSync(definitions, 'servers:\n  - name: team-mcp\n    transport: http\n    url: https://example.com/updated\n    tools: [codex]\n');
    const updated = await runCLI(home, ['inject']);

    expect(updated.code, updated.output).toBe(0);
    expect(updated.output).toMatch(/updated\s+codex\/team-mcp/);
    const result = fs.readFileSync(file, 'utf8');
    expect(result.startsWith(instructions)).toBe(true);
    expect(parseToml(result)).toMatchObject({ mcp_servers: { 'team-mcp': { url: 'https://example.com/updated' } } });
    const removed = await runCLI(home, ['remove']);
    expect(removed.code, removed.output).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(instructions);
  });

  it.each(['remove', 'inject'])('%s keeps an indented table after the managed server', async (command) => {
    const { home, file, definitions } = fixture();
    fs.writeFileSync(file, 'model = "gpt-5"\n');
    const installed = await runCLI(home, ['inject']);
    expect(installed.code, installed.output).toBe(0);
    fs.appendFileSync(file, '\n  [projects."/work"]\ntrust_level = "trusted"\n');
    if (command === 'inject') fs.writeFileSync(definitions, 'servers: []\n');

    const result = await runCLI(home, [command]);

    expect(result.code, result.output).toBe(0);
    expect(result.output).toMatch(/removed\s+codex\/team-mcp/);
    const remaining = fs.readFileSync(file, 'utf8');
    expect(remaining).toContain('  [projects."/work"]\ntrust_level = "trusted"\n');
    expect(parseToml(remaining)).toMatchObject({ model: 'gpt-5', projects: { '/work': { trust_level: 'trusted' } } });
  });
});
