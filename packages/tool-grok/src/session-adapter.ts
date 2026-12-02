/**
 * Grok stores one directory per session under `$GROK_HOME/sessions/<encoded-cwd>/<uuid>/`:
 * `summary.json` is the index, `updates.jsonl` is the ACP stream. teamai reads both and writes neither.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parseJson } from '@teamai/shared/json';
import { AgentAdapter, type SessionMeta, type SessionReadRef } from '@teamai/tool-core/sessions/base';
import type { ContentBlock, Message, Session } from '@teamai/tool-core/sessions/ir';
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

function iso(value: unknown): string {
  if (typeof value !== 'string' || value === '') return new Date(0).toISOString();
  const parsed = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));

  return Number.isNaN(parsed) ? new Date(0).toISOString() : new Date(parsed).toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function decodeCwd(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function sameDir(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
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

      if (projectPath !== undefined && !sameDir(cwd, projectPath)) continue;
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
          raw = await fs.readFile(path.join(dir, 'summary.json'), 'utf8');
        } catch {
          continue;
        }

        let parsed: ReturnType<typeof parseJson> | undefined;

        try {
          parsed = parseJson(raw);
        } catch {
          parsed = undefined;
        }

        const body = asRecord(parsed);
        const info = asRecord(body?.info);
        const sessionId = typeof info?.id === 'string' ? info.id : id;
        const recordedCwd = typeof info?.cwd === 'string' ? info.cwd : cwd;

        if (projectPath !== undefined && !sameDir(recordedCwd, projectPath)) continue;
        const title = typeof body?.generated_title === 'string' && body.generated_title !== ''
          ? body.generated_title
          : typeof body?.session_summary === 'string' && body.session_summary !== ''
            ? body.session_summary
            : fallbackTitle(sessionId);

        found.push({
          id: sessionId,
          cwd: recordedCwd,
          title,
          createdAt: iso(body?.created_at),
          updatedAt: iso(body?.updated_at),
          messageCount: typeof body?.num_chat_messages === 'number' ? body.num_chat_messages : undefined,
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
    let raw = '';

    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      raw = '';
    }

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

  for (const line of raw.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let parsed: ReturnType<typeof parseJson>;

    try {
      parsed = parseJson(line);
    } catch {
      continue;
    }

    const body = asRecord(parsed);
    const update = asRecord(asRecord(body?.params)?.update);
    const kind = update?.sessionUpdate;
    const role = kind === 'user_message_chunk' ? 'user' : kind === 'agent_message_chunk' ? 'assistant' : undefined;

    if (!role) continue;
    const content = asRecord(update?.content);
    const text = content?.type === 'text' && typeof content.text === 'string' ? content.text : '';

    if (text === '') continue;
    const block: ContentBlock = { type: 'text', text };
    const timestamp = iso(body?.timestamp);
    const previous = messages.at(-1);

    if (previous?.role === role) previous.content.push(block);
    else messages.push({ role, content: [block], timestamp });
  }

  return messages;
}
