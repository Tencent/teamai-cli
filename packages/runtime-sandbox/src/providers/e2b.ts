import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Sandbox } from 'e2b';
import type { Can, PlaceView, RuntimeFailure } from '@teamai/runtime-protocol';
import { identityOf, isSameProcess } from '@teamai/shared/process-group';
import { readRegularFileSync, writeNewFileSync } from '@teamai/shared/regular-file';
import type { JournalId } from '../journal.js';
import type { E2bOptions } from '../options.js';
import { COMMAND_MS, journalSandboxName, placeOfJournalSandbox, type ExecEnd, type PlaceKey, type Provider } from '../provider.js';
import { offerSignedIn } from '../sign-in.js';
import { LAUNCHABLE, WORKSPACES } from './cli.js';
import { collectPlace, copyInRoots, keptOf, preparePlace, type HostedFiles } from './hosted-copy.js';

const sdk = () => import('e2b');
const failed = (message: string) => ({ ok: false, failure: { code: 'sandbox_failed', message } }) satisfies { ok: false; failure: RuntimeFailure };

/**
 * E2B assigns ids, so a lookup and the copy it may start must exclude other openers of this attempt,
 * including another runtime process sharing the journal. A contender publishes its unique claim before
 * checking peers and withdraws if a peer is live. Only a dead holder's own claim is ever reclaimed.
 */
async function duringOpen<T>(state: string, name: string, action: () => Promise<T>): Promise<T | ReturnType<typeof failed>> {
  const dir = path.join(state, 'opening');
  const prefix = name + '.';
  const { pid, startTicks, pidNamespace } = await identityOf(process.pid);
  const mine = [name, pid, Date.now(), startTicks ?? '', encodeURIComponent(pidNamespace ?? ''), crypto.randomUUID()].join('.');
  const claim = path.join(dir, mine);

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

    for (;;) {
      writeNewFileSync(claim, '', { mode: 0o600 });

      try {
        let busy = false;

        for (const peer of fs.readdirSync(dir)) {
          if (peer === mine || !peer.startsWith(prefix)) continue;
          const [holder, written, ticks, namespace] = peer.slice(prefix.length).split('.');
          const identity = { pid: Number(holder), startedAt: Number(written), ...(ticks && { startTicks: Number(ticks) }), ...(namespace && { pidNamespace: decodeURIComponent(namespace) }) };

          if (await isSameProcess(identity) !== 'other') {
            busy = true;
            break;
          }

          fs.rmSync(path.join(dir, peer), { force: true });
        }

        if (!busy) return await action();
      } finally {
        fs.unlinkSync(claim);
      }

      await delay(30 + crypto.randomInt(40));
    }
  } catch {
    return failed('E2B could not coordinate opening this attempt. Check that the sandbox journal is writable.');
  }
}

/** E2B accepts one shell command. Quote each argument separately, including empty strings and literal quotes. */
function command(argv: string[]): string {
  return 'exec ' + argv.map((arg) => "'" + arg.replaceAll("'", "'\\''") + "'").join(' ');
}

function filesOf(sandbox: Sandbox): HostedFiles {
  return {
    async run(cmd, args, root) {
      const result = await sandbox.commands.run(command([cmd, ...args]), { ...(root && { user: 'root' }), timeoutMs: 0 });

      return result.stdout;
    },
    async write(file, data) { await sandbox.files.write(file, Uint8Array.from(data).buffer); },
    async read(file) { return Buffer.from(await sandbox.files.read(file, { format: 'bytes' })); },
  };
}

type Auth = { ok: true; apiKey: string; file?: string } | { ok: false; failure: RuntimeFailure };

function authOf(options: E2bOptions, env: NodeJS.ProcessEnv, home: string): Auth {
  const source = options.provider_auth?.E2B_API_KEY ?? 'env:E2B_API_KEY';
  const unavailable = (message: string): Auth => ({ ok: false, failure: { code: 'sandbox_unavailable', message } });

  if (source.startsWith('env:')) {
    const name = source.slice(4);
    const apiKey = env[name]?.trim();

    return apiKey ? { ok: true, apiKey } : unavailable(`E2B needs a sign-in on this machine. Set ${name} or specify provider_auth.E2B_API_KEY as file:<path>`);
  }

  const file = source.slice(5).replace(/^~(?=\/|$)/, home);

  try {
    const apiKey = readRegularFileSync(file, 'utf8').trim();

    if (apiKey) return { ok: true, apiKey, file };
  } catch {
    // A provider error must never echo a key or the SDK's request headers.
  }

  return unavailable(`E2B needs a readable, non-empty API key file at ${file}. Check provider_auth.E2B_API_KEY`);
}

/** Compare file identities so case aliases and symlinked ancestor directories cannot hide an overlap. */
function keyOutsidePlace(file: string, view: PlaceView): boolean {
  try {
    let at = fs.realpathSync(file);

    if (fs.statSync(at).nlink !== 1) return false;
    const roots = copyInRoots(view);
    const copied = [...roots.user, ...roots.root].map((root) => fs.statSync(root, { bigint: true, throwIfNoEntry: false }));

    for (;;) {
      const { dev, ino } = fs.statSync(at, { bigint: true });

      if (copied.some((root) => root?.dev === dev && root.ino === ino)) return false;
      const parent = path.dirname(at);

      if (parent === at) return true;
      at = parent;
    }
  } catch {
    return false;
  }
}

// envd can signal its command PID only. Membership in this guest cgroup follows forks, even if a parent exits.
const stepGroup = `set -eu
group="/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)/teamai-step"`;

const groupCommand = (action: string, script: string, ...args: string[]): string =>
  command(['sh', '-c', stepGroup + '\n' + script, action, ...args]);

/** One ephemeral E2B sandbox per attempt. Metadata recovers a creation interrupted before the journal saved its id. */
export function e2bProvider({ options, owner, state, env, home }: { options: E2bOptions; owner: JournalId; state: string; env: NodeJS.ProcessEnv; home: string }): Provider {
  const nameOf = (key: PlaceKey): string => journalSandboxName(owner, key);
  const dirOf = (id: string): string => path.join(state, crypto.createHash('sha256').update(id).digest('hex'));
  const auth = () => authOf(options, env, home);
  const removeBy = (id: string): string => `delete the sandbox for ${id} in the E2B dashboard or wait for its timeout`;
  const connect = async (id: string, apiKey: string): Promise<Sandbox> => (await sdk()).Sandbox.connect(id, { apiKey, timeoutMs: 1_000, requestTimeoutMs: COMMAND_MS });

  const listed = async (key?: PlaceKey) => {
    const signIn = auth();

    if (!signIn.ok) return signIn;
    const metadata = { 'teamai-owner': owner, ...(key && { 'teamai-place': nameOf(key) }) };
    const sandboxes: Array<PlaceKey & { id: string }> = [];

    try {
      const pages = (await sdk()).Sandbox.list({ apiKey: signIn.apiKey, requestTimeoutMs: COMMAND_MS, query: { metadata } });

      while (pages.hasNext) {
        for (const item of await pages.nextItems()) {
          const place = placeOfJournalSandbox(item.metadata['teamai-place'] ?? '');

          if (item.metadata['teamai-owner'] !== owner || place?.owner !== owner) continue;

          if (key && nameOf(place.key) !== nameOf(key)) continue;
          sandboxes.push({ id: item.sandboxId, ...place.key });
        }
      }

      return { ok: true as const, sandboxes };
    } catch {
      return failed('E2B could not list this journal’s sandboxes. Check E2B_API_KEY and the connection to E2B.');
    }
  };

  const destroy: Provider['destroy'] = async (id) => {
    const signIn = auth();

    if (!signIn.ok) return signIn;

    try {
      const remote = (await sdk()).Sandbox;
      // kill returns false when the sandbox has already expired.
      await remote.kill(id, { apiKey: signIn.apiKey, requestTimeoutMs: COMMAND_MS });
      fs.rmSync(dirOf(id), { recursive: true, force: true });

      return { ok: true };
    } catch {
      return failed(`E2B could not remove sandbox ${id}. To remove it by hand, ${removeBy(id)}.`);
    }
  };

  const find: Provider['find'] = async (key) => {
    const found = await listed(key);

    if (!found.ok) return found;
    let id: string | undefined;

    for (const item of found.sandboxes) {
      if (keptOf(dirOf(item.id)) !== undefined) {
        if (id !== undefined) return failed(`Multiple E2B sandboxes claim ${nameOf(key)}. Check the E2B dashboard before retrying.`);
        id = item.id;
      } else {
        // A partial copy must never be collected: missing files would look like deletions.
        const removed = await destroy(item.id);

        if (!removed.ok) return removed;
      }
    }

    return { ok: true, id };
  };

  const create: Provider['create'] = async (key, { view, deadline }) => {
    const signIn = auth();

    if (!signIn.ok) return signIn;

    if (signIn.file && !keyOutsidePlace(signIn.file, view)) {
      return { ok: false, failure: { code: 'bad_option', key: 'provider_auth', message: 'Use an E2B key file with a single hard link outside every directory and file copied to the sandbox.' } };
    }

    const needed = deadline ? Math.max(60_000, Date.parse(deadline) - Date.now() + 300_000) : 0;
    const timeoutMs = options.timeout ?? (needed || 45 * 60_000);

    if (timeoutMs < needed || timeoutMs > 24 * 3_600_000) {
      return { ok: false, failure: { code: 'bad_option', key: 'timeout', message: `An E2B sandbox must live until 5m past ${deadline} to copy the work back. Raise timeout within your plan's limit (at most 24h) or lower the step's limits` } };
    }

    let sandbox: Sandbox;

    try {
      sandbox = await (await sdk()).Sandbox.create(options.template, {
        apiKey: signIn.apiKey, timeoutMs, metadata: { 'teamai-owner': owner, 'teamai-place': nameOf(key) },
      });
    } catch {
      return failed(`E2B could not create a sandbox from template ${options.template}. Check the template, E2B_API_KEY and your plan's timeout and concurrency limits.`);
    }

    const id = sandbox.sandboxId;

    try {
      await sandbox.commands.run(groupCommand('teamai-prepare', 'mkdir -p "$group"; test -w "$group/cgroup.kill"'), { user: 'root', timeoutMs: COMMAND_MS });
      await preparePlace(filesOf(sandbox), view, dirOf(id), env);

      return { ok: true, id };
    } catch {
      const removed = await destroy(id);

      return failed(`E2B could not prepare sandbox ${id}. Check that the template supports root commands, tar and writable cgroup v2 with cgroup.kill. ${removed.ok ? 'The sandbox was deleted.' : removed.failure.message}`);
    }
  };

  return {
    family: 'copy',
    async reachable() {
      const signIn = auth();

      return signIn.ok ? { ok: true } : signIn;
    },
    async offer(credentials, instances) {
      const signIn = auth();

      if (!signIn.ok) return signIn;
      // The base template is for commands. A team's template supplies its chosen tools.
      const base = options.template === 'base';

      const { tools, unavailable } = offerSignedIn({
        tools: base ? [] : LAUNCHABLE, provider: 'e2b', credentials, stored: new Set(), env, instances,
        missing: () => (base ? { holder: 'the E2B base template', fix: 'name a template with the tool installed' } : undefined),
      });

      const can: Can = { workspace: WORKSPACES, isolation: 'sandbox', env: true, tokens: true, max_turns: true, setup: true, tools, end_turn: true, unattended: true, role: true };

      return { ok: true, can, host: { ok: false, refusal: 'An E2B sandbox cannot reach this machine on localhost.' }, unavailable, ownLogins: [], unusedGateways: {} };
    },
    owned: () => listed(),
    find: (key) => duringOpen(state, nameOf(key), () => find(key)),
    create: (key, open) => duringOpen(state, nameOf(key), async () => {
      // The runtime's earlier lookup may have raced another open. Repeat it while holding the same claim as the copy.
      const found = await find(key);

      if (!found.ok) return found;

      if (found.id !== undefined) return { ok: true as const, id: found.id };

      return create(key, open);
    }),
    async exec(id, spec, onOutput): Promise<ExecEnd> {
      const signIn = auth();

      if (!signIn.ok) return { kind: 'failed', failure: signIn.failure };

      if (Object.entries(spec.env).some(([name, value]) => name === 'E2B_API_KEY' || value === signIn.apiKey)) {
        return { kind: 'failed', failure: { code: 'bad_option', key: 'provider_auth', message: 'Keep the E2B API key on the host. Remove it from the step environment and credentials.' } };
      }

      const argv = ['env', ...spec.unset.flatMap((name) => ['-u', name]), '--', ...spec.argv];

      try {
        const remote = (await connect(id, signIn.apiKey)).commands;

        // Stop the launcher before it can fork. Only the root helper resumes it, after enrolling the PID.
        const child = await remote.run(command(['sh', '-c', 'kill -STOP "$$"; exec "$@"', 'teamai-step', ...argv]), {
          background: true, cwd: spec.cwd, envs: spec.env, timeoutMs: 0,
          onStdout: (data) => onOutput('stdout', data), onStderr: (data) => onOutput('stderr', data),
        });

        try {
          await remote.run(groupCommand('teamai-enroll', `while ! grep -q '^State:[[:space:]]*T' "/proc/$1/status"; do
  test -d "/proc/$1" || exit 1
  sleep 0.02
done
echo "$1" > "$group/cgroup.procs"
kill -CONT "$1"`, String(child.pid)), { user: 'root', timeoutMs: COMMAND_MS });
        } catch {
          await remote.kill(child.pid);

          return { kind: 'failed', failure: { code: 'exec_failed', message: 'E2B could not start the command in the attempt’s cgroup.' } };
        }

        const result = await child.wait();

        return { kind: 'exited', code: result.exitCode };
      } catch (error) {
        const { CommandExitError, SandboxNotFoundError } = await sdk();

        if (error instanceof CommandExitError) return { kind: 'exited', code: error.exitCode };

        if (error instanceof SandboxNotFoundError) return { kind: 'failed', failure: { code: 'runtime_gone', message: `E2B sandbox ${id} is gone. Its timeout may have expired.` } };

        return { kind: 'failed', failure: { code: 'exec_failed', message: `E2B could not run the command in sandbox ${id}.` } };
      }
    },
    async stop(id) {
      const signIn = auth();

      if (!signIn.ok) return signIn;

      try {
        const remote = (await connect(id, signIn.apiKey)).commands;
        const signal = AbortSignal.timeout(COMMAND_MS);
        // The template's startup command has a tag. Only stop commands launched in this attempt.
        const active = async () => (await remote.list({ signal })).filter((process) => !process.tag);
        const commands = await active();
        await Promise.all(commands.map(({ pid }) => remote.kill(pid, { signal })));

        // The leader may already be gone. cgroup.kill also reaches its remaining children and closes the fork race.
        await remote.run(groupCommand('teamai-stop', `echo 1 > "$group/cgroup.kill"
while ! grep -qx 'populated 0' "$group/cgroup.events"; do sleep 0.02; done`), { user: 'root', timeoutMs: COMMAND_MS, signal });

        return { ok: true };
      } catch (error) {
        if (error instanceof (await sdk()).SandboxNotFoundError) return { ok: true };

        return failed(`E2B could not stop commands in sandbox ${id}. To remove it, ${removeBy(id)}.`);
      }
    },
    destroy,
    async collect(id) {
      const signIn = auth();

      if (!signIn.ok) return signIn;

      try {
        const kept = keptOf(dirOf(id));

        if (!kept) return failed(`E2B sandbox ${id} has no complete place to copy back.`);
        await collectPlace(filesOf(await connect(id, signIn.apiKey)), kept);

        return { ok: true };
      } catch {
        return failed(`E2B could not copy the work of sandbox ${id} back. Check the sandbox lifetime, tar and the connection to E2B.`);
      }
    },
    name: nameOf,
    display: (key) => ({ label: `${nameOf(key)} (e2b)`, fields: { sandbox: nameOf(key), template: options.template } }),
    removal: (place) => removeBy(nameOf(place)),
  };
}
