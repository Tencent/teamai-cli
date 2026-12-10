#!/usr/bin/env node
/**
 * Standalone local mock of the teamai HTTP backend — the three local-agent
 * interfaces (report / sync / ack) and a skill zip download endpoint. Use it to
 * exercise `teamai init --http`, `teamai pull`, and the hooks-driven status
 * reporter end to end on a dev box.
 *
 * Usage:
 *   node scripts/mock-teamai-server.mjs                 # port 8787, key "dev-key"
 *   PORT=9000 API_KEY=secret node scripts/mock-teamai-server.mjs
 *
 * To drive the first `sync` with any commands, set SEED_SYNC_FILE to a JSON
 * array of them. SEED_INSTALL=<slug> still seeds one install_skill. Set only
 * one of the two.
 *
 * Then point teamai at it:
 *   teamai login dev-key
 *   teamai init --http http://127.0.0.1:8787
 *   TEAMAI_REPORT_ENDPOINT=http://127.0.0.1:8787 TEAMAI_REPORT_AGENTS=codebuddy \
 *     teamai hook-dispatch session-start --tool codebuddy < /dev/null
 */

import fs from 'node:fs';
import http from 'node:http';
import { zipSync, strToU8 } from 'fflate';

const PORT = Number(process.env.PORT ?? 8787);
const API_KEY = process.env.API_KEY ?? 'dev-key';
const SEED_INSTALL = process.env.SEED_INSTALL ?? '';
const SEED_SYNC_FILE = process.env.SEED_SYNC_FILE ?? '';

if (SEED_SYNC_FILE && SEED_INSTALL) {
  console.error('Set only one of SEED_SYNC_FILE and SEED_INSTALL.');
  process.exit(1);
}

function loadSeedCommands() {
  if (!SEED_SYNC_FILE) return null;

  let parsed;

  try {
    parsed = JSON.parse(fs.readFileSync(SEED_SYNC_FILE, 'utf8'));
  } catch (error) {
    console.error(`SEED_SYNC_FILE ${SEED_SYNC_FILE}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }

  if (!Array.isArray(parsed)) {
    console.error(`SEED_SYNC_FILE ${SEED_SYNC_FILE} must be a JSON array of sync commands.`);
    process.exit(1);
  }

  return parsed;
}

const seededCommands = loadSeedCommands();

let pendingCommands = seededCommands ?? (SEED_INSTALL
  ? [
      {
        id: 1,
        type: 'install_skill',
        skill_slug: SEED_INSTALL,
        skill_version: '1.0.0',
        download_url: `http://127.0.0.1:${PORT}/download?slug=${SEED_INSTALL}&access_token=smh`,
      },
    ]
  : []);

function buildSkillZip(slug) {
  return zipSync({
    [`${slug}/SKILL.md`]: strToU8(`---\nname: ${slug}\nversion: 1.0.0\ndescription: mock skill\n---\nbody`),
  });
}

async function readBody(req) {
  const chunks = [];

  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf-8');

  return raw ? JSON.parse(raw) : {};
}

async function handleRequest(req, res) {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);

  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  if (req.method === 'GET' && url.pathname === '/download') {
    const slug = url.searchParams.get('slug') ?? 'skill';
    res.writeHead(200, { 'Content-Type': 'application/zip' });
    res.end(Buffer.from(buildSkillZip(slug)));

    return;
  }

  if ((req.headers.authorization ?? '') !== `Bearer ${API_KEY}`) {
    json(401, { error: 'unauthorized' });

    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/local-agent/report') {
    const body = await readBody(req);
    console.log('[report]', JSON.stringify(body));
    json(200, { ok: true, instance_id: 'local-mock-abc123' });

    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/local-agent/sync') {
    const body = await readBody(req);
    console.log('[sync]', JSON.stringify(body));
    const commands = pendingCommands;
    pendingCommands = [];
    json(200, { ok: true, commands });

    return;
  }

  // ack: the command id now travels in the request body (id: int).
  if (req.method === 'POST' && url.pathname === '/api/local-agent/commands/ack') {
    const body = await readBody(req);
    console.log(`[ack ${body.id}]`, JSON.stringify(body));
    json(200, { ok: true });

    return;
  }

  json(404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((e) => {
    console.error('[error]', e instanceof Error ? e.message : String(e));

    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'internal error' }));
    }
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`mock teamai server on http://127.0.0.1:${PORT} (API_KEY=${API_KEY})`);

  if (SEED_SYNC_FILE) console.log(`seeded sync from ${SEED_SYNC_FILE}: ${pendingCommands.length} command(s)`);

  if (SEED_INSTALL) console.log(`seeded sync install_skill: ${SEED_INSTALL}`);
});
