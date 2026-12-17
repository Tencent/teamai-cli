const { spawnSync } = require('node:child_process');
const fs = require('node:fs');

const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const inject = spawnSync(cfg.node, [cfg.cli, 'hooks', 'inject'], { cwd: cfg.home, env: cfg.env, encoding: 'utf8' });
const injectOutput = String(inject.stdout || '') + String(inject.stderr || '');

if (inject.status !== 0) {
  console.log(injectOutput);
  process.exit(1);
}

if (!/codebuddy/i.test(injectOutput)) {
  console.log(injectOutput);
  process.exit(2);
}

const wrapper = `${cfg.home}\\.teamai\\bin\\teamai-codebuddy-hook`;

if (fs.existsSync(wrapper)) {
  let text = fs.readFileSync(wrapper, 'utf8');
  const matched = text.match(/"([^"]+index\.js)"/);

  // Git Bash collapses \\ inside the wrapper's double quotes, so a UNC entry
  // (a checkout reached through a WSL path) would be launched as C:\wsl.localhost\...
  // Rewrite that entry with forward slashes. A normal drive path already exists and is left as inject wrote it.
  if (matched && (matched[1].startsWith('\\\\') || !fs.existsSync(matched[1]))) {
    text = text.replace(matched[1], cfg.cli.replace(/\\/g, '/'));
    fs.writeFileSync(wrapper, text);
  }
}

if (!fs.existsSync(cfg.settings)) {
  console.log(injectOutput);
  console.log('inject reported success but wrote no CodeBuddy settings');
  process.exit(3);
}

const settings = JSON.parse(fs.readFileSync(cfg.settings, 'utf8'));
const command = settings.hooks.SessionStart[0].hooks[0].command;

if (!command.includes(cfg.bashForward) || !command.includes('hook-dispatch session-start --tool codebuddy')) {
  console.log(command);
  process.exit(3);
}

const hook = spawnSync(command, {
  cwd: cfg.home,
  env: cfg.env,
  encoding: 'utf8',
  input: cfg.input,
  shell: true,
});
const hookOutput = String(hook.stdout || '') + String(hook.stderr || '');

if (hook.status !== 0) {
  console.log(command);
  console.log(hookOutput);
  process.exit(4);
}

const log = fs.existsSync(cfg.debugLog) ? fs.readFileSync(cfg.debugLog, 'utf8') : '';

if (!log.includes('[hook-dispatch] session-start/codebuddy ')) {
  console.log('COMMAND ' + command);
  console.log('HOOK ' + JSON.stringify(hookOutput));
  console.log('LOG ' + log);
  process.exit(5);
}

console.log('PATH-ONLY-OK');
