import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { windowsPowerShell } from './powershell.js';

/** Prefix shared by payload files handed to a detached child. */
export const PAYLOAD_FILE_PREFIX = 'teamai-hook-';

/** Output kept from a failed PowerShell attempt for its diagnostic line. */
const TAIL_CHARS = 200;

export interface WmiSpawnOptions {
  cwd?: string;
  stdin?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  onUnavailable?: (detail: string, workingDir: string) => void;
}

/**
 * Create a detached child through the WMI service instead of CreateProcess.
 *
 * Windows hosts can run hook commands inside a job object and terminate that
 * job when the hook's direct child exits. A process created by the WMI service
 * is outside the job by construction. WMI has no STDIN pipe, so `stdin`
 * travels as a temp file named on the command line (`--stdin-file`).
 *
 * @returns true when the child was created; false when WMI refused or failed.
 */
export async function trySpawnDetachedViaWmi(
  command: string,
  args: string[],
  options: WmiSpawnOptions = {},
): Promise<boolean> {
  const { cwd, stdin, env, platform = process.platform, onUnavailable } = options;

  if (platform !== 'win32') return false;

  let payloadFile: string | undefined;
  let dataFile: string | undefined;
  let launcherFile: string | undefined;
  const workingDir = cwd && fs.existsSync(cwd) ? cwd : os.tmpdir();

  if (stdin !== undefined) {
    payloadFile = path.join(os.tmpdir(), `${PAYLOAD_FILE_PREFIX}${process.pid}-${Date.now()}.json`);

    try {
      writeTempFile(payloadFile, stdin);
    } catch {
      return false;
    }

    args = [...args, '--stdin-file', payloadFile];
  }

  if (env !== undefined) {
    const stamp = `${process.pid}-${Date.now()}`;

    dataFile = path.join(os.tmpdir(), `${PAYLOAD_FILE_PREFIX}env-${stamp}.json`);
    launcherFile = path.join(os.tmpdir(), `${PAYLOAD_FILE_PREFIX}bootstrap-${stamp}.cjs`);
    const host = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));

    try {
      writeTempFile(dataFile, JSON.stringify({ command, args, env: host, cwd: workingDir }));
      writeTempFile(launcherFile, nodeBootstrapSource(dataFile, launcherFile));
    } catch {
      if (payloadFile) fs.rmSync(payloadFile, { force: true });

      return false;
    }

    command = process.execPath;
    args = [launcherFile];
  }

  // Give the escaped child a headless console that its descendants can share.
  const conhost = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'conhost.exe');
  const commandLine = [conhost, '--headless', command, ...args].map(quoteWindowsArg).join(' ');
  const dirArg = psLiteral(workingDir);

  // The type accelerator is the fast path. The cmdlet form is the fallback for
  // hosts whose PowerShell policy or language mode rejects the accelerator.
  const refusal = 'if ($r.ReturnValue -ne 0) { Write-Output ("ReturnValue=" + $r.ReturnValue); exit 3 }';
  const commandArg = psLiteral(commandLine);

  const attempt = (startup: string, create: string) =>
    [startup, '$s.ShowWindow = [uint16]0', create, refusal].join('; ');

  const attempts = [
    attempt(
      "$s = ([wmiclass]'Win32_ProcessStartup').CreateInstance()",
      `$r = ([wmiclass]'Win32_Process').Create(${commandArg}, ${dirArg}, $s)`,
    ),
    attempt(
      '$s = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${commandArg}; CurrentDirectory = ${dirArg}; ProcessStartupInformation = $s }`,
    ),
  ];

  let lastDetail = 'no attempt made';

  for (const script of attempts) {
    const { code, tail } = await runPowerShell(script);

    if (code === 0) return true;
    lastDetail = `exit ${code}${tail ? `: ${tail}` : ''}`;

    // Exit 3 is the provider refusing the call: the other spelling would be
    // refused the same way. Any other failure is the script's own.
    if (code === 3) break;
  }

  if (payloadFile) fs.rmSync(payloadFile, { force: true });

  if (dataFile) fs.rmSync(dataFile, { force: true });

  if (launcherFile) fs.rmSync(launcherFile, { force: true });

  onUnavailable?.(lastDetail, workingDir);

  return false;
}

/**
 * The WMI provider starts a process with its own environment, not the hook's.
 * Launch a small Node bootstrap that restores the hook environment and runs
 * the requested command as its child. Node is already the hook's runtime and
 * works through the same headless-console path as the bundle's other WMI
 * children. The bootstrap removes the private data file before it spawns.
 */
function nodeBootstrapSource(dataFile: string, launcherFile: string): string {
  return [
    "const { spawn } = require('node:child_process');",
    "const fs = require('node:fs');",
    `const dataFile = ${JSON.stringify(dataFile)};`,
    `const launcherFile = ${JSON.stringify(launcherFile)};`,
    "const data = JSON.parse(fs.readFileSync(dataFile, 'utf8'));",
    'fs.rmSync(dataFile, { force: true });',
    'try { fs.rmSync(launcherFile, { force: true }); } catch {}',
    "const child = spawn(data.command, data.args, { cwd: data.cwd, env: data.env, stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });",
    "child.on('error', () => process.exit(127));",
    "child.on('exit', (code) => process.exit(code ?? 1));",
  ].join('\n');
}

/** Write a private temporary hand-off file before the regular-file helper can load. */
function writeTempFile(file: string, contents: string): void {
  // This module runs in the uncached hook entry, before the regular-file helper is available.
  // oxlint-disable-next-line teamai/step-path-writes
  fs.writeFileSync(file, contents, { encoding: 'utf8', mode: 0o600 });
}

/** Run one PowerShell attempt; `code` is its exit status, `tail` its last output. */
async function runPowerShell(script: string): Promise<{ code: number | null; tail: string }> {
  const ps = spawn(
    windowsPowerShell(),
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
  );

  let tail = '';

  const keep = (chunk: Buffer | string) => {
    tail = (tail + String(chunk)).slice(-TAIL_CHARS);
  };

  ps.stdout?.on('data', keep);
  ps.stderr?.on('data', keep);

  return new Promise((resolve) => {
    ps.on('error', (error) => resolve({ code: null, tail: error.message }));
    ps.on('close', (code) => resolve({ code, tail }));
  });
}

/** Encode a value as a PowerShell single-quoted literal. */
function psLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Quote one CreateProcess argument, leaving plain paths and flags untouched. */
function quoteWindowsArg(arg: string): string {
  return /[\s"]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg;
}
