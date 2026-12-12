import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { signalGroup, signalPid } from '@teamai/shared/process-group';
import { Sandbox as Directory } from './vercel-fake-sdk.js';

// Reuse the hosted fake's separate filesystem and process groups. E2B assigns ids, lists by metadata,
// accepts a shell command and reports a non-zero exit by throwing.
const state = process.env.FAKE_VERCEL_STATE ?? '/nonexistent';
const folder = (id: string): string => path.join(state, 'sandboxes', id);
const Meta = z.object({ tags: z.record(z.string(), z.string()) });
const Command = z.object({ pid: z.number(), exitCode: z.number().nullable() });

export class SandboxNotFoundError extends Error {}

export class CommandExitError extends Error {
  constructor(readonly exitCode: number) { super('Command failed'); }
}

interface RunOptions {
  user?: string;
  background?: boolean;
  cwd?: string;
  envs?: Record<string, string>;
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
}

export class Sandbox {
  readonly sandboxId: string;

  private constructor(private readonly box: Directory) {
    this.sandboxId = box.name;
  }

  static async create(template: string, opts: { apiKey: string; metadata: Record<string, string>; timeoutMs: number; envs?: unknown }): Promise<Sandbox> {
    if (!opts.apiKey || opts.envs !== undefined) throw new Error('Expected host auth only');

    return new Sandbox(await Directory.create({ runtime: template, timeout: opts.timeoutMs, tags: opts.metadata }));
  }

  static async connect(id: string): Promise<Sandbox> {
    if (!fs.existsSync(folder(id))) throw new SandboxNotFoundError();

    return new Sandbox(await Directory.get({ name: id }));
  }

  static list(opts: { query: { metadata: Record<string, string> } }) {
    return {
      hasNext: true,
      async nextItems() {
        this.hasNext = false;
        const all = await (await Directory.list({})).toArray();

        return all.flatMap(({ name }) => {
          const { tags } = Meta.parse(JSON.parse(fs.readFileSync(path.join(folder(name), 'meta.json'), 'utf8')));

          return Object.entries(opts.query.metadata).every(([key, value]) => tags[key] === value) ? [{ sandboxId: name, metadata: tags }] : [];
        });
      },
    };
  }

  static async kill(id: string): Promise<boolean> {
    if (!fs.existsSync(folder(id))) return false;
    await (await Directory.get({ name: id })).delete();

    return true;
  }

  readonly files = {
    write: (file: string, data: ArrayBuffer) => this.box.writeFiles([{ path: file, content: Buffer.from(data) }]),
    read: (file: string) => this.box.readFileToBuffer({ path: file }),
  };

  private running() {
    const dir = path.join(folder(this.sandboxId), 'commands');

    return fs.readdirSync(dir).flatMap((file) => {
      const { pid, exitCode } = Command.parse(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));

      return exitCode === null && signalPid(pid, 0) === 'sent' ? [{ pid, cmdId: path.basename(file, '.json') }] : [];
    });
  }

  readonly commands = {
    list: async () => this.running(),
    kill: async (pid: number) => {
      const running = this.running().find((entry) => entry.pid === pid);

      return running !== undefined && signalPid(pid, 'SIGKILL') === 'sent';
    },
    run: async (line: string, opts: RunOptions) => {
      // Decode the quoted argv without running a local shell on a string containing guest paths.
      if (!line.startsWith("exec '") || !line.endsWith("'")) throw new Error('Expected quoted argv');
      const [cmd, ...args] = line.slice(6, -1).split("' '").map((arg) => arg.replaceAll("'\\''", "'"));

      // Model the guest's cgroup using this fake sandbox's own detached process groups on macOS and Linux.
      if (cmd === 'sh' && opts.user === 'root' && args[0] === '-c') {
        const groups = path.join(folder(this.sandboxId), 'step-groups');

        if (args[2] === 'teamai-prepare') {
          const hold = path.join(state, 'hold-prepare');

          if (fs.existsSync(hold)) {
            fs.writeFileSync(path.join(state, 'preparing'), '');

            while (fs.existsSync(hold)) await new Promise((resolve) => { setTimeout(resolve, 10); });
          }

          fs.writeFileSync(groups, '');

          return { exitCode: 0, stdout: '' };
        }

        if (args[2] === 'teamai-enroll') {
          const pid = Number(args[3]);

          if (!this.running().some((entry) => entry.pid === pid)) throw new Error('Unknown command');
          const deadline = Date.now() + 5_000;

          while (!execFileSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('T')) {
            if (Date.now() >= deadline) throw new Error('Launcher did not stop');
            await new Promise((resolve) => { setTimeout(resolve, 10); });
          }

          fs.appendFileSync(groups, pid + '\n');
          signalPid(pid, 'SIGCONT');

          return { exitCode: 0, stdout: '' };
        }

        if (args[2] === 'teamai-stop') {
          for (const pid of fs.readFileSync(groups, 'utf8').trim().split('\n').filter(Boolean)) signalGroup(Number(pid), 'SIGKILL');
          fs.writeFileSync(groups, '');

          return { exitCode: 0, stdout: '' };
        }
      }

      // A prompt names the result file inside its text. Map it into the same guest tree as plain path arguments.

      const guestArg = (arg: string): string => {
        if (arg === process.execPath) return 'node';

        if (arg === '/bin/sh') return 'sh';

        if (!opts.cwd || path.isAbsolute(arg)) return arg;
        const parent = path.dirname(opts.cwd) + '/';

        return arg.replaceAll(parent, path.join(folder(this.sandboxId), 'root', parent));
      };

      const child = await this.box.runCommand({ cmd, args: args.map(guestArg), cwd: opts.cwd, env: opts.envs, sudo: opts.user === 'root' });

      const wait = async () => {
        let stdout = '';

        for await (const event of child.logs()) {
          if (event.stream === 'stdout') {
            stdout += event.data;
            opts.onStdout?.(event.data);
          } else opts.onStderr?.(event.data);
        }

        const { exitCode } = await child.wait();

        if (exitCode !== 0) throw new CommandExitError(exitCode);

        return { exitCode, stdout };
      };

      if (!opts.background) return wait();
      const { pid } = Command.parse(JSON.parse(fs.readFileSync(path.join(folder(this.sandboxId), 'commands', child.cmdId + '.json'), 'utf8')));

      return { pid, wait };
    },
  };
}
