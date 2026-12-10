import { createHmac } from 'node:crypto';
import { autoDetectInit, loadTeamConfig } from './config.js';
import { log } from '@teamai/shared/log';
import { redactWithEnv } from '@teamai/shared/redact';
import { getWebhookSharing, type LocalConfig, type WebhookEndpoint, type WebhookConfig, type WebhookPayload } from './types.js';
import { formatFeishuMessage, formatWecomMessage, formatGenericJson, type WebhookMessage } from './webhook-formatters.js';

/**
 * Send a webhook notification to all configured endpoints.
 */
export async function sendWebhook(
  event: string,
  payload: Partial<WebhookPayload>,
  config?: WebhookConfig,
): Promise<void> {
  if (!config) {
    // oxlint-disable-next-line teamai/config-load-options -- notification sending retains normal config migration and has no preview option
    const { teamConfig } = await autoDetectInit();
    config = getWebhookSharing(teamConfig);
  }

  if (!config.enabled || config.endpoints.length === 0) return;

  const fullPayload: WebhookPayload = {
    event,
    timestamp: new Date().toISOString(),
    tool: payload.tool ?? 'unknown',
    sessionId: payload.sessionId,
    cwd: payload.cwd,
    team: payload.team,
    username: payload.username,
    data: payload.data ?? {},
  };

  const matchingEndpoints = config.endpoints.filter(
    (ep) => ep.events.includes(event) || ep.events.includes('*'),
  );

  if (matchingEndpoints.length === 0) return;

  await Promise.allSettled(
    matchingEndpoints.map((ep) => sendToEndpoint(ep, fullPayload)),
  );
}

/**
 * Send webhook to a single endpoint with retry logic. Resolves to whether the
 * endpoint accepted the event; every failure is logged here and never thrown,
 * so a webhook can never fail the command that fired it.
 */
async function sendToEndpoint(
  endpoint: WebhookEndpoint,
  payload: WebhookPayload,
): Promise<boolean> {
  const { url, type, secret, timeout, retries } = endpoint;

  const body = formatMessage(type, payload);
  const serialized = JSON.stringify(body);
  // Defense-in-depth: scrub any secret that slipped through the field whitelist
  // before the payload leaves the machine (#701). Route the whole outbound string
  // through the shared redact module rather than hand-masking at the call site.
  const outbound = redactWithEnv(serialized);

  const headerEntries: [string, string][] = [
    ['Content-Type', type === 'json' ? 'application/json' : 'text/plain; charset=utf-8'],
  ];

  if (secret) {
    // Sign the exact bytes sent so a receiver that verifies the signature over
    // the request body accepts it (#703).
    const signature = createHmac('sha256', secret)
      .update(outbound)
      .digest('hex');

    headerEntries.push(['X-TeamAI-Signature', `sha256=${signature}`]);
  }

  const headers = Object.fromEntries(headerEntries);

  for (let attempt = 0; attempt <= retries; attempt++) {
    let failure: string;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: outbound,
        signal: controller.signal,
      });

      if (response.ok) {
        log.debug(`Webhook sent successfully to ${url}`);

        return true;
      }

      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        log.warn(`Webhook to ${url} failed with status ${response.status} (not retrying)`);

        return false;
      }

      failure = `status ${response.status}`;
    } catch (error) {
      failure = error instanceof Error && error.name === 'AbortError'
        ? `timed out after ${timeout}ms`
        : error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timeoutId);
    }

    if (attempt < retries) {
      const delay = Math.pow(2, attempt) * 1000;
      log.debug(`Webhook to ${url} failed (${failure}), retrying in ${delay}ms...`);
      await new Promise((resolve) => setTimeout(resolve, delay));
    } else {
      log.warn(`Webhook to ${url} failed after ${retries + 1} attempt(s): ${failure}`);
    }
  }

  return false;
}

/**
 * Format message based on webhook type.
 */
function formatMessage(
  type: WebhookEndpoint['type'],
  payload: WebhookPayload,
): WebhookMessage {
  switch (type) {
    case 'feishu':
      return formatFeishuMessage(payload);
    case 'wecom':
      return formatWecomMessage(payload);
    default:
      return formatGenericJson(payload);
  }
}

/**
 * Load webhook config from the team config of `localConfig`'s scope, or of the
 * scope detected from the process cwd when none is given.
 */
export async function loadWebhookConfig(
  localConfig?: LocalConfig,
  options: { dryRun?: boolean } = {},
): Promise<WebhookConfig> {
  if (!localConfig) return getWebhookSharing((await autoDetectInit(undefined, options)).teamConfig);
  const teamConfig = await loadTeamConfig(localConfig.repo.localPath, localConfig);

  if (!teamConfig) throw new Error(`No usable team config (teamai.yaml) in ${localConfig.repo.localPath}.`);

  return getWebhookSharing(teamConfig);
}

/**
 * List all configured webhook endpoints.
 */
export async function listWebhooks(): Promise<WebhookEndpoint[]> {
  // Read-only: the load never persists a migration (#893).
  return (await loadWebhookConfig(undefined, { dryRun: true })).endpoints;
}

/**
 * Test webhook by sending a test event.
 */
export async function testWebhook(url?: string, options: { dryRun?: boolean } = {}): Promise<void> {
  if (url?.trim() === '') {
    log.error('--url requires a non-blank webhook URL.');
    process.exitCode = 1;

    return;
  }

  const config = await loadWebhookConfig(undefined, { dryRun: options.dryRun });

  const endpoints = url === undefined
    ? config.endpoints
    : config.endpoints.filter((ep) => ep.url === url);

  if (options.dryRun) {
    log.info(`[dry-run] Would send a test webhook to ${endpoints.length} endpoint(s).`);

    return;
  }

  if (config.endpoints.length === 0) {
    log.warn('No webhook endpoints configured.');

    return;
  }

  if (endpoints.length === 0) {
    log.error(`No webhook endpoint matches ${url}.`);
    process.exitCode = 1;

    return;
  }

  const testPayload: WebhookPayload = {
    event: 'webhook-test',
    timestamp: new Date().toISOString(),
    tool: 'teamai-cli',
    data: {
      message: 'This is a test webhook from TeamAI CLI',
    },
  };

  for (const endpoint of endpoints) {
    log.info(`Testing webhook to ${endpoint.url}...`);

    if (await sendToEndpoint(endpoint, testPayload)) {
      log.success(`Webhook test successful: ${endpoint.url}`);
    } else {
      log.error(`Webhook test failed: ${endpoint.url}`);
      process.exitCode = 1;
    }
  }
}
