import path from 'node:path';
import { z } from 'zod';
import { getUserHome } from '@teamai/shared/home';
import { isJsonObject, JsonObjectSchema, type JsonObject, type JsonValue } from '@teamai/shared/json';
import type { LocalConfig } from './types.js';
import { isAgentExcluded, recordedToolRootDir } from './types.js';
import { exportDigest } from './env-sh-exports.js';
import { CLAUDE_SETTINGS_MODEL_KEYS } from './models/switch.js';
import type { EnvVariable } from './resources/env.js';
import { ENV_KEY_RE, envName, sameEnvName } from './resources/env-key.js';
import { isReservedTeamEnvKey } from './env-reserved.js';
import { descriptorOf, hookSyntaxOf, toolInstancesFor } from './tool-registry.js';
import { toolHome, toolHomeOf } from './tool-home.js';
import { TOOL_IDS, type ToolId } from './tools.js';
import { withFileLock } from './update.js';
import { settingsReconcileLockPath } from './settings-reconcile-lock.js';
import {
  pathExists,
  readJsonObject,
  remove,
  writeJson,
  writeJsonAtomic,
  writeJsonKeepingComments,
} from './utils/fs.js';

type ManagedFile = Record<string, string>;

type ManagedRecord = Record<string, ManagedFile>;

const ManagedRecordSchema = z.record(z.string(), z.record(z.string(), z.string()));
const RECORD_LOCK_WAIT = { attempts: 20, delayMs: 100 };
const MODEL_KEYS = new Set(CLAUDE_SETTINGS_MODEL_KEYS.map(envName));
const CLAUDE = 'claude';

export interface ClaudeSettingsEnvChange {
  tool: string;
  file: string;
  action: 'updated' | 'removed' | 'skipped';
  keys?: string[];
  reason?: string;
  notable?: true;
}

interface Target {
  tool: string;
  base: ToolId;
  file: string;
}

export function claudeSettingsEnvRecordPath(): string {
  return path.join(getUserHome(), '.teamai', 'claude-settings-env-managed.json');
}

async function loadRecord(): Promise<ManagedRecord> {
  const read = await readJsonObject(claudeSettingsEnvRecordPath());

  if (read.kind !== 'ok') return {};
  const parsed = ManagedRecordSchema.safeParse(read.value);

  return parsed.success ? parsed.data : {};
}

/** The record for uninstall, or null when its file exists but cannot be trusted. */
async function loadRecordForRemoval(): Promise<ManagedRecord | null> {
  const read = await readJsonObject(claudeSettingsEnvRecordPath());

  if (read.kind === 'missing') return {};

  if (read.kind !== 'ok') return null;

  const parsed = ManagedRecordSchema.safeParse(read.value);

  return parsed.success ? parsed.data : null;
}

async function saveRecord(record: ManagedRecord): Promise<void> {
  if (Object.keys(record).length === 0) await remove(claudeSettingsEnvRecordPath());
  else await writeJsonAtomic(claudeSettingsEnvRecordPath(), record, { mode: 0o600 });
}

async function resolveTargets(localConfig: LocalConfig): Promise<Target[]> {
  const targets: Target[] = [];
  const files = new Set<string>();

  const shippedHome = (tool: ToolId) =>
    recordedToolRootDir(tool, localConfig.toolRoots) ?? toolHome(tool);

  const shipped = TOOL_IDS.map((tool) => ({ tool, base: tool, home: shippedHome(tool) }));

  const instances = toolInstancesFor('use').flatMap(({ name, extends: base, home: own }) => {
    const home = own === undefined ? shippedHome(base) : toolHomeOf(name)?.dir;

    return home === undefined ? [] : [{ tool: name, base, home }];
  });

  for (const { tool, base, home } of [...shipped, ...instances]) {
    if (
      descriptorOf(base).autoCompact !== CLAUDE ||
      isAgentExcluded(localConfig, tool) ||
      !(await pathExists(home))
    )
      continue;
    const file = path.join(home, 'settings.json');

    if (files.has(file)) continue;
    files.add(file);
    targets.push({ tool, base, file });
  }

  return targets;
}

function desiredClaudeEnv(
  variables: readonly EnvVariable[],
): Map<string, { key: string; value: string }> {
  const desired = new Map<string, { key: string; value: string }>();

  for (const variable of variables) {
    if (
      !variable.agents?.includes(CLAUDE) ||
      !ENV_KEY_RE.test(variable.key) ||
      isReservedTeamEnvKey(variable.key)
    )
      continue;
    desired.set(envName(variable.key), { key: variable.key, value: variable.value });
  }

  return desired;
}

/** The settings.env object to edit, `invalid` for a non-object value, or an empty object when absent. */
function claudeEnv(settings: JsonObject): JsonObject | 'invalid' {
  if (settings.env === undefined) return {};

  return isJsonObject(settings.env) ? { ...settings.env } : 'invalid';
}

function currentKey(env: JsonObject, name: string): string | undefined {
  return sameEnvName(Object.keys(env), name);
}

/** A JSON string without a runtime `typeof` branch. */
function stringValue(value: JsonValue | undefined): string | undefined {
  const parsed = z.string().safeParse(value);

  return parsed.success ? parsed.data : undefined;
}

/**
 * Apply the variables that opt into Claude settings.env. The record holds a
 * value digest per key, so teamai removes only entries it still owns.
 */
export async function reconcileClaudeSettingsEnvForConfig(
  variables: readonly EnvVariable[],
  localConfig: LocalConfig,
  record: Readonly<ManagedRecord>,
): Promise<{ changes: ClaudeSettingsEnvChange[]; managed: ManagedRecord }> {
  const managed: ManagedRecord = structuredClone(record);
  const changes: ClaudeSettingsEnvChange[] = [];
  const desired = desiredClaudeEnv(variables);
  const targets = await resolveTargets(localConfig);

  for (const target of targets) {
    const read = await readJsonObject(target.file, hookSyntaxOf(target.base));

    if (read.kind === 'invalid') {
      changes.push({
        tool: target.tool,
        file: target.file,
        action: 'skipped',
        reason: `${target.file} could not be parsed; left as it is`,
        notable: true,
      });
      continue;
    }

    const settings: JsonObject = read.kind === 'ok'
      ? JsonObjectSchema.parse(read.value)
      : JsonObjectSchema.parse({});

    const env = claudeEnv(settings);

    if (env === 'invalid') {
      changes.push({
        tool: target.tool,
        file: target.file,
        action: 'skipped',
        reason: 'settings.json env is not an object',
        notable: true,
      });
      continue;
    }

    const fileRecord = { ...managed[target.file] };
    const updated: string[] = [];
    const removed: string[] = [];
    const kept: string[] = [];
    const ignored: string[] = [];

    const eligible = new Map([...desired].filter(([name]) => !MODEL_KEYS.has(name)));

    for (const [name, variable] of eligible) {
      const actual = currentKey(env, variable.key);
      const value = actual === undefined ? undefined : stringValue(env[actual]);
      const owned = fileRecord[name];
      const digest = exportDigest(variable.key, variable.value);

      if (actual === undefined) {
        env[variable.key] = variable.value;
        fileRecord[name] = digest;
        updated.push(variable.key);
      } else if (
        owned !== undefined &&
        value !== undefined &&
        owned === exportDigest(actual, value)
      ) {
        if (value !== variable.value) {
          env[actual] = variable.value;
          updated.push(variable.key);
        }

        fileRecord[name] = digest;
      } else {
        delete fileRecord[name];
        kept.push(variable.key);
      }
    }

    for (const [name, variable] of desired) {
      if (MODEL_KEYS.has(name)) ignored.push(variable.key);
    }

    const desiredNames = new Set(eligible.keys());

    for (const [name, digest] of Object.entries(fileRecord)) {
      if (desiredNames.has(name)) continue;
      const actual = currentKey(env, name);
      const value = actual === undefined ? undefined : stringValue(env[actual]);

      if (
        actual !== undefined &&
        value !== undefined &&
        digest === exportDigest(actual, value)
      ) {
        delete env[actual];
        removed.push(actual);
      }

      delete fileRecord[name];
    }

    if (Object.keys(fileRecord).length === 0) delete managed[target.file];
    else managed[target.file] = fileRecord;

    if (updated.length > 0 || removed.length > 0) {
      if (Object.keys(env).length === 0) delete settings.env;
      else settings.env = env;
      await writeJsonKeepingComments(target.file, settings, () => writeJson(target.file, settings));
    }

    if (updated.length > 0) {
      changes.push({ tool: target.tool, file: target.file, action: 'updated', keys: updated });
    }

    if (removed.length > 0) {
      changes.push({ tool: target.tool, file: target.file, action: 'removed', keys: removed });
    }

    if (kept.length > 0) {
      changes.push({
        tool: target.tool,
        file: target.file,
        action: 'skipped',
        keys: kept,
        reason: 'the member set their own value',
        notable: true,
      });
    }

    if (ignored.length > 0) {
      changes.push({
        tool: target.tool,
        file: target.file,
        action: 'skipped',
        keys: ignored,
        reason: 'model and provider settings are managed by teamai models',
        notable: true,
      });
    }
  }

  return { changes, managed };
}

/** Serialize record updates across projects and remove only team-owned settings entries. */
export async function reconcileClaudeSettingsEnvLocked(
  variables: readonly EnvVariable[],
  localConfig: LocalConfig,
): Promise<ClaudeSettingsEnvChange[] | null> {
  const run = await withFileLock(
    settingsReconcileLockPath(),
    RECORD_LOCK_WAIT,
    async () => {
      const record = await loadRecord();

      const { changes, managed } = await reconcileClaudeSettingsEnvForConfig(
        variables,
        localConfig,
        record,
      );

      if (JSON.stringify(managed) !== JSON.stringify(record)) await saveRecord(managed);

      return changes;
    },
  );

  return run.held ? run.value : null;
}

/**
 * Remove every settings.env entry TeamAI still owns before uninstall deletes
 * the record. A value the member edited stays and is no longer managed.
 */
export async function removeClaudeSettingsEnvLocked(): Promise<{
  changes: ClaudeSettingsEnvChange[];
  left: string[];
} | null> {
  const run = await withFileLock(
    settingsReconcileLockPath(),
    RECORD_LOCK_WAIT,
    async () => {
      const record = await loadRecordForRemoval();

      if (record === null) {
        return { changes: [], left: [claudeSettingsEnvRecordPath()] };
      }

      const managed: ManagedRecord = structuredClone(record);
      const changes: ClaudeSettingsEnvChange[] = [];
      const left: string[] = [];

      for (const [file, fileRecord] of Object.entries(record)) {
        const read = await readJsonObject(file, hookSyntaxOf(CLAUDE));

        if (read.kind === 'invalid') {
          left.push(file);
          continue;
        }

        const settings: JsonObject = read.kind === 'ok'
          ? JsonObjectSchema.parse(read.value)
          : JsonObjectSchema.parse({});

        const env = claudeEnv(settings);

        if (env === 'invalid') {
          left.push(file);
          continue;
        }

        const removed: string[] = [];

        for (const [name, digest] of Object.entries(fileRecord)) {
          const actual = currentKey(env, name);
          const value = actual === undefined ? undefined : stringValue(env[actual]);

          if (
            actual !== undefined &&
            value !== undefined &&
            digest === exportDigest(actual, value)
          ) {
            delete env[actual];
            removed.push(actual);
          }
        }

        if (removed.length > 0) {
          try {
            if (Object.keys(env).length === 0) delete settings.env;
            else settings.env = env;
            await writeJsonKeepingComments(file, settings, () => writeJson(file, settings));
            changes.push({ tool: CLAUDE, file, action: 'removed', keys: removed });
            delete managed[file];
          } catch {
            left.push(file);
          }
        } else {
          delete managed[file];
        }
      }

      await saveRecord(managed);

      return { changes, left };
    },
  );

  return run.held ? run.value : null;
}
