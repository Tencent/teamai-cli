/**
 * Grok stores one directory per session under `$GROK_HOME/sessions/<encoded-cwd>/<uuid>/`:
 * `summary.json` is the index, `updates.jsonl` is the ACP stream. teamai reads both and writes neither.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { z } from 'zod';
import { JsonValueSchema, lenientList, parseJson } from '@teamai/shared/json';
import { readRegularFile } from '@teamai/shared/regular-file';
import { AgentAdapter, type SessionMeta, type SessionReadRef } from '@teamai/tool-core/sessions/base';
import { toolArgumentsFrom, type Message, type Session, type ToolCallBlock } from '@teamai/tool-core/sessions/ir';
import { isSafeSessionFileId } from '@teamai/tool-core/sessions/ids';
import { fallbackTitle } from '@teamai/tool-core/sessions/title';

interface Summary {
  id: string;
  cwd: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  dir: string;
}

const SummaryFile = z.object({
  info: z.object({
    id: z.string().optional().catch(undefined),
    cwd: z.string().optional().catch(undefined),
  }).optional().catch(undefined),
  generated_title: z.string().optional().catch(undefined),
  session_summary: z.string().optional().catch(undefined),
  created_at: z.string().optional().catch(undefined),
  updated_at: z.string().optional().catch(undefined),
  num_chat_messages: z.number().optional().catch(undefined),
});

const TextContent = z.object({ type: z.literal('text'), text: z.string() });
const ToolText = z.object({ type: z.literal('content'), content: TextContent });

const UpdateLine = z.object({
  timestamp: z.union([z.string(), z.number().transform((seconds) => new Date(seconds * 1_000))]).optional().catch(undefined),
  params: z.object({
    update: z.discriminatedUnion('sessionUpdate', [
      z.object({ sessionUpdate: z.enum(['user_message_chunk', 'agent_message_chunk']), content: TextContent }),
      z.object({
        sessionUpdate: z.literal('tool_call'),
        toolCallId: z.string().min(1),
        title: z.string().min(1),
        rawInput: JsonValueSchema.optional(),
      }),
      z.object({
        sessionUpdate: z.literal('tool_call_update'),
        toolCallId: z.string().min(1),
        status: z.enum(['completed', 'failed']),
        content: lenientList(ToolText).optional(),
      }),
    ]),
  }),
});

function iso(value: string | Date | undefined): string {
  if (value === undefined || value === '') return new Date(0).toISOString();
  const date = value instanceof Date ? value : new Date(value.replace(/(\.\d{3})\d+/, '$1'));

  return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function titleOf(generated: string | undefined, summary: string | undefined, sessionId: string): string {
  if (generated !== undefined && generated !== '') return generated;

  if (summary !== undefined && summary !== '') return summary;

  return fallbackTitle(sessionId);
}

function decodeCwd(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

async function sameDir(a: string, b: string): Promise<boolean> {
  const left = path.resolve(a);
  const right = path.resolve(b);

  if (left === right) return true;

  if (process.platform !== 'win32' || left.toLowerCase() !== right.toLowerCase()) return false;

  // Check the filesystem rather than folding case in case-sensitive Windows directories.
  try {
    const [realLeft, realRight] = await Promise.all([fs.realpath(left), fs.realpath(right)]);

    return realLeft === realRight;
  } catch {
    return false;
  }
}

/** Grok CLI sessions, read from `summary.json` and `updates.jsonl`. */
export class GrokAdapter extends AgentAdapter {
  static readonly platform = 'grok';

  constructor(private readonly storeDir: string) {
    super();
  }

  get platform(): string {
    return 'grok';
  }

  private async summaries(projectPath?: string): Promise<Summary[]> {
    let workspaces: string[];

    try {
      workspaces = await fs.readdir(this.storeDir);
    } catch {
      return [];
    }

    const found: Summary[] = [];

    for (const encoded of workspaces) {
      const cwd = decodeCwd(encoded);

      if (projectPath !== undefined && !await sameDir(cwd, projectPath)) continue;
      const workspace = path.join(this.storeDir, encoded);
      let sessions: string[];

      try {
        sessions = await fs.readdir(workspace);
      } catch {
        continue;
      }

      for (const id of sessions) {
        if (!isSafeSessionFileId(id)) continue;
        const dir = path.join(workspace, id);
        let raw: string;

        try {
          raw = await readRegularFile(path.join(dir, 'summary.json'), 'utf8');
        } catch {
          continue;
        }

        let body: z.infer<typeof SummaryFile> | undefined;

        try {
          const parsed = SummaryFile.safeParse(parseJson(raw));

          if (parsed.success) body = parsed.data;
        } catch {
          body = undefined;
        }

        const sessionId = body?.info?.id ?? id;
        const recordedCwd = body?.info?.cwd ?? cwd;

        if (projectPath !== undefined && !await sameDir(recordedCwd, projectPath)) continue;

        found.push({
          id: sessionId,
          cwd: recordedCwd,
          title: titleOf(body?.generated_title, body?.session_summary, sessionId),
          createdAt: iso(body?.created_at),
          updatedAt: iso(body?.updated_at),
          messageCount: body?.num_chat_messages,
          dir,
        });
      }
    }

    return found;
  }

  override async listConversations(projectPath?: string): Promise<SessionMeta[]> {
    const summaries = await this.summaries(projectPath);

    return summaries.map((summary) => ({
      sessionId: summary.id,
      title: summary.title,
      cwd: summary.cwd,
      platform: this.platform,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      messageCount: summary.messageCount,
      filePath: path.join(summary.dir, 'updates.jsonl'),
    }));
  }

  override async existingSessionId(sessionId: string, projectPath?: string): Promise<string | undefined> {
    const summaries = await this.summaries(projectPath);

    return summaries.some((summary) => summary.id === sessionId) ? sessionId : undefined;
  }

  override async readSession(ref: SessionReadRef): Promise<Session> {
    const summaries = await this.summaries(ref.projectPath);
    const summary = summaries.find((item) => item.id === ref.sessionId);

    if (!summary) throw new Error(`grok session ${ref.sessionId} was not found`);
    const file = ref.filePath ?? path.join(summary.dir, 'updates.jsonl');
    const raw = await readRegularFile(file, 'utf8');

    return {
      sessionId: summary.id,
      title: summary.title,
      cwd: summary.cwd,
      platform: this.platform,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      messages: messagesOf(raw),
    };
  }

  override writeSession(): Promise<string> {
    return Promise.reject(new Error('teamai does not write grok sessions'));
  }

  override deleteSession(): Promise<boolean> {
    return Promise.resolve(false);
  }

  override isReady(): boolean {
    return this.storeDir !== '';
  }
}

function messagesOf(raw: string): Message[] {
  const messages: Message[] = [];
  const pending = new Set<string>();

  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let stored: ReturnType<typeof parseJson>;

    try {
      stored = parseJson(line);
    } catch {
      continue;
    }

    const parsed = UpdateLine.safeParse(stored);

    if (!parsed.success) continue;
    const { timestamp, params: { update } } = parsed.data;
    const previous = messages.at(-1);

    if (update.sessionUpdate === 'tool_call') {
      const call: ToolCallBlock = { type: 'tool_call', callId: update.toolCallId, toolName: update.title, arguments: toolArgumentsFrom(update.rawInput) };

      pending.add(call.callId);

      if (previous?.role === 'assistant') previous.content.push(call);
      else messages.push({ role: 'assistant', content: [call], timestamp: iso(timestamp) });
      continue;
    }

    if (update.sessionUpdate === 'tool_call_update') {
      if (!pending.delete(update.toolCallId)) continue;
      const content = update.content?.map((part) => part.content.text).join('\n') ?? '';

      messages.push({ role: 'user', content: [{ type: 'tool_result', callId: update.toolCallId, content, isError: update.status === 'failed' }], timestamp: iso(timestamp) });
      continue;
    }

    const text = update.content.text;

    if (text === '') continue;
    const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant';
    const previousText = previous?.content.at(-1);

    if (previous?.role === role && previousText?.type === 'text') previousText.text += text;
    else messages.push({ role, content: [{ type: 'text', text }], timestamp: iso(timestamp) });
  }

  return messages;
}
