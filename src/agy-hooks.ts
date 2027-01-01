import path from 'node:path';
import type { JsonObject } from '@teamai/shared/json';
import { getDispatchCommand, POST_TOOL_USE_WILDCARD_KEY, type BuiltinHookOverride } from './builtin-hooks.js';
import { hookAdapterDir } from './locate.js';
import { bridgedTeamHookEvents } from './bridged-team-hooks.js';
import { readJsonObject, writeJsonAtomic } from './utils/fs.js';

/**
 * Antigravity CLI, the Antigravity app and Antigravity IDE all load `~/.gemini/config/hooks.json`, an object of
 * named hooks. teamai owns the one named `teamai` and leaves every other name alone.
 */
const HOOK_NAME = 'teamai';

export function agyHookFile(): string {
  return path.join(hookAdapterDir('agy-hooks'), 'hooks.json');
}

/** agy runs a hook command with `sh -c`, or `cmd /c` on Windows, where the POSIX wrapper has no shell to run in. */
function dispatchCommand(event: string): string {
  return process.platform === 'win32' ? `teamai hook-dispatch ${event} --tool agy` : getDispatchCommand(event, 'agy');
}

/** The time the built-in pass gets, and every event at least. */
const BUILTIN_TIMEOUT = 60;

/** The built-in hook key whose dispatch each agy event runs. */
const BUILTIN_EVENT_KEYS = {
  SessionStart: 'Hook dispatch session-start',
  PreInvocation: 'Hook dispatch prompt-submit',
  PostToolUse: POST_TOOL_USE_WILDCARD_KEY,
  Stop: 'Hook dispatch stop',
} as const;

/**
 * teamai's named hook: the built-in events the team's `builtin.disabled` keeps, and
 * PreToolUse only when a team or agent hook needs it, since it runs before every tool
 * call. Each event waits as long as the slowest team hook on it (`team`: Claude event
 * to seconds), as each entry also runs the team's hooks.
 */
function teamaiHook(team: ReadonlyMap<string, number>, override?: BuiltinHookOverride): JsonObject {
  const disabled = new Set(override?.disabled ?? []);

  const command = (event: string, claudeEvent: string, builtinKey?: string): AgyHookCommand => {
    const builtin = builtinKey === undefined ? BUILTIN_TIMEOUT : override?.overrides?.[builtinKey]?.timeout ?? BUILTIN_TIMEOUT;

    return { type: 'command', command: dispatchCommand(event), timeout: Math.max(builtin, team.get(claudeEvent) ?? 0) };
  };

  const hook: JsonObject = {};

  if (!disabled.has(BUILTIN_EVENT_KEYS.SessionStart)) hook.SessionStart = [command('session-start', 'SessionStart', BUILTIN_EVENT_KEYS.SessionStart)];

  if (!disabled.has(BUILTIN_EVENT_KEYS.PreInvocation)) hook.PreInvocation = [command('prompt-submit', 'UserPromptSubmit', BUILTIN_EVENT_KEYS.PreInvocation)];

  if (!disabled.has(BUILTIN_EVENT_KEYS.PostToolUse)) hook.PostToolUse = [{ matcher: '*', hooks: [command('post-tool-use', 'PostToolUse', BUILTIN_EVENT_KEYS.PostToolUse)] }];

  if (!disabled.has(BUILTIN_EVENT_KEYS.Stop)) hook.Stop = [command('stop', 'Stop', BUILTIN_EVENT_KEYS.Stop)];

  // PreToolUse has no built-in entry: it runs only while a team or agent hook needs it.
  if (team.has('PreToolUse')) hook.PreToolUse = [{ matcher: '*', hooks: [command('pre-tool-use', 'PreToolUse')] }];

  return hook;
}

/** One command agy runs for an event. */
type AgyHookCommand = { type: 'command'; command: string; timeout: number };

/** Write teamai's named hook, or remove it with `removeAll`. A hooks.json that is not a JSON object is left as it is. */
export async function reconcileAgyHooks(options: { removeAll?: boolean; builtinOverride?: BuiltinHookOverride } = {}): Promise<void> {
  const file = agyHookFile();
  const read = await readJsonObject(file);

  if (read.kind === 'invalid') throw new Error(`${file} is not valid JSON (${read.error}); fix it so teamai can add its hooks.`);
  const hooks = read.kind === 'ok' ? read.value : {};

  if (options.removeAll) {
    if (!(HOOK_NAME in hooks)) return;
    delete hooks[HOOK_NAME];
  } else {
    const hook = teamaiHook(await bridgedTeamHookEvents('agy'), options.builtinOverride);

    // A team that disables every built-in event leaves nothing for agy to run.
    if (Object.keys(hook).length === 0) delete hooks[HOOK_NAME];
    else hooks[HOOK_NAME] = hook;
  }

  await writeJsonAtomic(file, hooks);
}

/** Whether hooks.json carries teamai's named hook. */
export async function hasAgyHooks(): Promise<boolean> {
  const read = await readJsonObject(agyHookFile());

  return read.kind === 'ok' && HOOK_NAME in read.value;
}
