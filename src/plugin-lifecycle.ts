/** Plugin lifecycle reconciliation engine. All I/O is injected via `ReconcileDeps` for pure-logic testing. */

import { createHash } from 'node:crypto';
import { z } from 'zod';

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

/** Desired plugin state delivered by the backend get-config response. */
export interface PluginDescriptor {
  slug: string;
  version?: string;
  /** Install package + inject hooks. Does not start the daemon. */
  installCmd: string;
  /** Falls back to `installCmd` when absent. */
  updateCmd?: string;
  uninstallCmd: string;
  /** Setup command; plugin daemonizes itself and registers autostart. */
  runCmd: string;
}

/** Persisted plugin state in the local manifest. */
export interface PluginState {
  slug: string;
  version?: string;
  /** true = installed and setup completed; false = partial/failed. */
  ready: boolean;
  installedAt?: string;
  /** Required: needed by uninstall when the plugin is removed from desired list. */
  uninstallCmd: string;
  /**
   * SHA-256 of the resolved install/update/run commands (uninstall excluded).
   * Lets reconcile detect launch-argument changes (endpoint, topic_id, secrets,
   * and so on) even when `version` is unchanged. A hash is stored rather than the
   * raw commands so that secret material in `runCmd` never lands in the
   * plugin-state file on disk.
   */
  cmdFingerprint?: string;
  /** ISO timestamp of last failed attempt; used for failure cooldown. */
  lastAttemptAt?: string;
  lastError?: string;
}

// ---------------------------------------------------------------------------
// Injected dependencies
// ---------------------------------------------------------------------------

/** All external effects are injected so the reconciler can be unit-tested in isolation. */
export interface ReconcileDeps {
  /** Read the current plugin manifest (slug -> PluginState). */
  readPlugins(): Promise<Record<string, PluginState>>;
  /**
   * Atomically mutate the plugin manifest. The caller holds a cross-process
   * lock around load → fn(map) → save.
   */
  mutatePlugins(fn: (map: Record<string, PluginState>) => void): Promise<void>;
  /**
   * Execute a shell command string. Rejects on non-zero exit or timeout.
   * Callers must ensure the command string contains no secret material.
   */
  execCommand(cmd: string, timeoutMs: number, slug: string): Promise<void>;
  runTimeoutMs?: number;
  /** Return current epoch milliseconds. Injected so tests can control time. */
  now(): number;
  log: { debug(msg: string): void; warn(msg: string): void };
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const UPDATE_TIMEOUT_MS = 5 * 60 * 1000;
const UNINSTALL_TIMEOUT_MS = 5 * 60 * 1000;

/** Setup daemonizes quickly; allow 1 minute. */
const RUN_TIMEOUT_MS = 60 * 1000;
const FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const PLUGIN_MESSAGE_LIMIT = 200;

// ---------------------------------------------------------------------------
// Private helpers
// ---------------------------------------------------------------------------

/**
 * Fingerprint the commands that actually (re)provision the plugin: install,
 * update, and run (including launch args substituted into runCmd). A change
 * yields a different hash, which reconcile treats as a reason to re-run.
 *
 * `uninstallCmd` is deliberately excluded: it only runs when the plugin is
 * removed from the desired list, so a change to it should not force an
 * install/run cycle on a healthy plugin. Fields are joined with a NUL
 * separator so shifting content across a boundary cannot produce a collision.
 */
export function commandFingerprint(d: PluginDescriptor): string {
  const sep = String.fromCharCode(0);
  const parts = [d.installCmd, d.updateCmd ?? '', d.runCmd];

  return createHash('sha256').update(parts.join(sep)).digest('hex');
}

function makeReadyState(d: PluginDescriptor, deps: ReconcileDeps): PluginState {
  return {
    slug: d.slug,
    version: d.version,
    ready: true,
    installedAt: new Date(deps.now()).toISOString(),
    uninstallCmd: d.uninstallCmd,
    cmdFingerprint: commandFingerprint(d),
    lastAttemptAt: undefined,
    lastError: undefined,
  };
}

// ---------------------------------------------------------------------------
// Core exports
// ---------------------------------------------------------------------------

export type PluginReconcileAction = 'install' | 'update' | 'uninstall' | 'steady' | 'cooldown';

export type PluginErrorKind = 'exit' | 'signal' | 'timeout' | 'spawn';

/** Structured subprocess failure carrying metadata safe to report without raw output. */
export class PluginCommandError extends Error {
  readonly kind: PluginErrorKind;
  readonly exitCode?: number;
  readonly signal?: string;
  readonly errno?: string;

  constructor(
    message: string,
    info: { kind: PluginErrorKind; exitCode?: number; signal?: string; errno?: string },
  ) {
    super(message);
    this.name = 'PluginCommandError';
    this.kind = info.kind;
    this.exitCode = info.exitCode;
    this.signal = info.signal;
    this.errno = info.errno;
  }
}

const SafeErrorCodeSchema = z.string().regex(/^[A-Z0-9_]+$/);

/** Format a plugin failure as a structured error type / exit code, never including subprocess output. */
export function formatPluginReportError(err: Error | undefined): string {
  if (err instanceof PluginCommandError) {
    if (err.kind === 'exit') {
      return Number.isInteger(err.exitCode) ? `command failed (exit ${err.exitCode})` : 'command failed';
    }

    if (err.kind === 'signal') {
      const signal = SafeErrorCodeSchema.safeParse(err.signal).data;

      return signal ? `command killed by ${signal}` : 'command killed by signal';
    }

    if (err.kind === 'timeout') return 'command timed out';

    if (err.kind === 'spawn') {
      const errno = SafeErrorCodeSchema.safeParse(err.errno).data;

      return errno ? `spawn error (${errno})` : 'spawn error';
    }
  }

  const errno = err && 'code' in err ? SafeErrorCodeSchema.safeParse(err.code).data : undefined;

  return errno ? `error (${errno})` : 'command failed';
}

/** One plugin's outcome. `steady` and `cooldown` are local bookkeeping and are not reported. */
export interface PluginReconcileResult {
  slug: string;
  version?: string;
  action: PluginReconcileAction;
  status: 'success' | 'failed' | 'skipped';
  message?: string;
  /** Structured failure summary safe to transmit off-machine (no subprocess output). */
  reportMessage?: string;
}

function clipPluginMessage(message: string): string {
  return message.length <= PLUGIN_MESSAGE_LIMIT ? message : message.slice(0, PLUGIN_MESSAGE_LIMIT);
}

/** Whether this round must use the failure backoff instead of the success pull interval. */
export function pluginReconcileNeedsBackoff(results: PluginReconcileResult[]): boolean {
  return results.some((result) => result.status === 'failed' || result.action === 'cooldown');
}

/**
 * Reconcile desired plugin state against local manifest.
 *
 * Phase A: for each desired plugin, install/update as needed; plugin self-daemonizes via runCmd.
 * Phase B: for each locally-known plugin absent from desired, uninstall it.
 * Each plugin is handled independently; one failure does not block others.
 * A command failure or a cooldown skip is returned so the caller can retry soon.
 * A steady plugin, including a fingerprint backfill, is a success and is not reported.
 */
export async function reconcilePlugins(
  desired: PluginDescriptor[],
  deps: ReconcileDeps,
): Promise<PluginReconcileResult[]> {
  const local = await deps.readPlugins();
  const desiredSlugs = new Set(desired.map((d) => d.slug));
  const results: PluginReconcileResult[] = [];

  // Phase A: install / update / steady-state
  for (const d of desired) {
    const e = local[d.slug];
    let action: PluginReconcileAction = 'install';

    try {
      if (!e || !e.ready) {
        action = 'install';

        // Not installed or previous attempt failed → try install (subject to cooldown)
        if (e?.lastAttemptAt && deps.now() - Date.parse(e.lastAttemptAt) < FAILURE_COOLDOWN_MS) {
          deps.log.debug(`plugin ${d.slug}: in failure cooldown, skip`);
          results.push({ slug: d.slug, version: d.version, action: 'cooldown', status: 'skipped' });
          continue;
        }

        deps.log.debug(`plugin ${d.slug}: installing${d.version ? ' version ' + d.version : ''}`);
        await deps.execCommand(d.installCmd, INSTALL_TIMEOUT_MS, d.slug);
        await deps.execCommand(d.runCmd, deps.runTimeoutMs ?? RUN_TIMEOUT_MS, d.slug);
        await deps.mutatePlugins((m) => {
          m[d.slug] = makeReadyState(d, deps);
        });
        deps.log.debug(`plugin ${d.slug}: installed and setup complete`);
        results.push({ slug: d.slug, version: d.version, action: 'install', status: 'success' });
      } else {
        const currentFp = commandFingerprint(d);
        const versionChanged = d.version !== undefined && e.version !== d.version;
        // A stored fingerprint that no longer matches means the provisioning
        // commands (install/update/run, including launch args in runCmd) changed.
        const cmdChanged = e.cmdFingerprint !== undefined && e.cmdFingerprint !== currentFp;

        if (versionChanged || cmdChanged) {
          action = 'update';

          const reason = versionChanged
            ? `version ${e.version ?? '(unknown)'} -> ${d.version}`
            : 'command/launch-arg change';

          deps.log.debug(`plugin ${d.slug}: updating (${reason})`);
          await deps.execCommand(d.updateCmd ?? d.installCmd, UPDATE_TIMEOUT_MS, d.slug);
          await deps.execCommand(d.runCmd, deps.runTimeoutMs ?? RUN_TIMEOUT_MS, d.slug);
          await deps.mutatePlugins((m) => {
            m[d.slug] = makeReadyState(d, deps);
          });
          deps.log.debug(`plugin ${d.slug}: updated (${reason})`);
          results.push({ slug: d.slug, version: d.version, action: 'update', status: 'success' });
        } else if (e.cmdFingerprint === undefined) {
          // Plugin installed before fingerprinting existed: backfill the fingerprint
          // without re-running, so drift is detected from here on. (We cannot know
          // whether it already drifted, so we do not force a re-run on upgrade.)
          action = 'steady';
          deps.log.debug(`plugin ${d.slug}: backfilling command fingerprint`);
          await deps.mutatePlugins((m) => {
            if (m[d.slug]) m[d.slug].cmdFingerprint = currentFp;
          });
          results.push({ slug: d.slug, version: e.version, action: 'steady', status: 'success' });
        } else {
          // Steady state — plugin self-manages, teamai is no-op.
          results.push({ slug: d.slug, version: e.version, action: 'steady', status: 'success' });
        }
      }
    } catch (err) {
      const msg = clipPluginMessage(err instanceof Error ? err.message : String(err));
      deps.log.warn(`plugin ${d.slug} reconcile failed: ${msg}`);
      await deps.mutatePlugins((m) => {
        const prev = m[d.slug];

        const base: PluginState = prev ?? {
          slug: d.slug,
          version: d.version,
          ready: false,
          uninstallCmd: d.uninstallCmd,
        };

        // Preserve ready=true if the plugin was already healthy (transient error)
        if (!prev || !prev.ready) {
          base.ready = false;
        }

        base.lastAttemptAt = new Date(deps.now()).toISOString();
        base.lastError = msg;
        m[d.slug] = base;
      });
      results.push({
        slug: d.slug,
        version: d.version,
        action,
        status: 'failed',
        message: msg,
        reportMessage: formatPluginReportError(err instanceof Error ? err : undefined),
      });
    }
  }

  // Phase B: remove plugins that are no longer in desired list
  for (const slug of Object.keys(local)) {
    if (desiredSlugs.has(slug)) continue;
    const e = local[slug];

    try {
      deps.log.debug(`plugin ${slug}: uninstalling (removed from desired list)`);
      await deps.execCommand(e.uninstallCmd, UNINSTALL_TIMEOUT_MS, slug);
      await deps.mutatePlugins((m) => {
        delete m[slug];
      });
      deps.log.debug(`plugin ${slug}: uninstalled`);
      results.push({ slug, version: e.version, action: 'uninstall', status: 'success' });
    } catch (err) {
      const msg = clipPluginMessage(err instanceof Error ? err.message : String(err));
      deps.log.warn(`plugin ${slug} uninstall failed: ${msg}`);
      results.push({
        slug,
        version: e.version,
        action: 'uninstall',
        status: 'failed',
        message: msg,
        reportMessage: formatPluginReportError(err instanceof Error ? err : undefined),
      });
    }
  }

  return results;
}

/**
 * Tear down all locally-tracked plugins.
 *
 * Called when uninstalling teamai itself. Each plugin is handled independently;
 * a failure only warns and continues.
 */
export async function teardownAllPlugins(deps: ReconcileDeps): Promise<void> {
  const plugins = await deps.readPlugins();

  for (const [slug, state] of Object.entries(plugins)) {
    try {
      deps.log.debug(`plugin ${slug}: tearing down`);
      await deps.execCommand(state.uninstallCmd, UNINSTALL_TIMEOUT_MS, slug);
      await deps.mutatePlugins((m) => {
        delete m[slug];
      });
      deps.log.debug(`plugin ${slug}: torn down`);
    } catch (err) {
      deps.log.warn(`plugin ${slug} teardown failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const PLUGIN_CMD_FIELDS = new Set([
  'install_cmd',
  'update_cmd',
  'uninstall_cmd',
  'run_cmd',
  'version',
]);

const PLUGIN_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Parse a raw get-config response into structured plugin descriptors and substitution vars.
 *
 * New contract: iterate over each top-level key; if the value is an object that contains
 * non-empty `install_cmd`, `run_cmd`, and `uninstall_cmd` strings, it is a plugin whose
 * slug equals that key. Substitution vars are every finite number or non-empty
 * string field in the same section whose name is a valid `${placeholder}`
 * identifier (`[A-Za-z_][A-Za-z0-9_]*`). Command/version fields are excluded.
 * If two plugin sections share a field name, the later section wins.
 */
export interface PluginConfig {
  vars: Record<string, string>;
  plugins: PluginDescriptor[];
}

const NonEmptyText = z.string().min(1);

/** A get-config section that is a plugin; an optional field that is not a non-empty string reads as absent. */
const PluginSectionSchema = z.looseObject({
  install_cmd: NonEmptyText,
  run_cmd: NonEmptyText,
  uninstall_cmd: NonEmptyText,
  version: NonEmptyText.optional().catch(undefined),
  update_cmd: NonEmptyText.optional().catch(undefined),
});

/** A substitution var's value: a finite number as its decimal text, or a non-empty string. */
const PluginVarSchema = z.union([z.number().transform(String), NonEmptyText]);

/** The response's sections by key; an array's entries are keyed by index, and any other response has none. */
const GetConfigSectionsSchema = z.union([
  z.record(z.string(), z.unknown()),
  z.array(z.unknown()).transform((items) => Object.fromEntries(items.entries())),
]).catch({});

const GetConfigSchema = GetConfigSectionsSchema.transform((sections): PluginConfig => {
  const vars: Record<string, string> = {};
  const plugins: PluginDescriptor[] = [];

  for (const [key, section] of Object.entries(sections)) {
    const parsed = PluginSectionSchema.safeParse(section);

    if (!parsed.success) continue;
    const s = parsed.data;

    for (const [field, value] of Object.entries(s)) {
      if (PLUGIN_CMD_FIELDS.has(field) || !PLUGIN_VAR_NAME.test(field)) continue;
      const text = PluginVarSchema.safeParse(value);

      if (text.success) vars[field] = text.data;
    }

    plugins.push({
      slug: key,
      version: s.version,
      installCmd: s.install_cmd,
      updateCmd: s.update_cmd,
      uninstallCmd: s.uninstall_cmd,
      runCmd: s.run_cmd,
    });
  }

  return { vars, plugins };
});

/** Parse a raw get-config response; see the contract above. */
export const parseGetConfig = GetConfigSchema.parse;

/** Replace ${key} occurrences in cmd with vars[key]. Unknown keys are left untouched. */
export function substituteVars(cmd: string, vars: Record<string, string>): string {
  return cmd.replace(/\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (match, key: string) =>
    key in vars ? vars[key] : match
  );
}

/** Return the list of unresolved ${...} placeholder names remaining in cmd. */
export function unresolvedPlaceholders(cmd: string): string[] {
  const found = new Set<string>();

  for (const match of cmd.matchAll(/\$\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g)) {
    found.add(match[1]);
  }

  return [...found];
}
