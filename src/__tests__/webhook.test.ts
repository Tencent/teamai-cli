import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Mocks ────────────────────────────────────────────────

const mockAutoDetectInit = vi.fn().mockResolvedValue({
  localConfig: { repo: { localPath: '/tmp', remote: '' }, username: 'test', scope: 'user' },
  teamConfig: {
    team: 'test',
    sharing: {
      webhooks: {
        enabled: true,
        endpoints: [
          {
            url: 'https://open.feishu.cn/open-apis/bot/v2/hook/test',
            type: 'feishu',
            events: ['push', 'pull', 'skill-use'],
            timeout: 5000,
            retries: 3,
          },
          {
            url: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
            type: 'wecom',
            events: ['push', 'session-start'],
            timeout: 5000,
            retries: 3,
          },
        ],
      },
    },
  },
});

vi.mock('../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config.js')>()),
  autoDetectInit: mockAutoDetectInit,
}));

vi.mock('@teamai/shared/log', () => ({
  log: { info: vi.fn(), success: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Mock fetch globally
const mockFetch = vi.fn();
vi.stubGlobal('fetch', mockFetch);

describe('webhook', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockResolvedValue({ ok: true, status: 200 });
  });

  describe('sendWebhook', () => {
    it('should send webhook to matching endpoints', async () => {
      const { sendWebhook } = await import('../webhook.js');

      await sendWebhook('push', {
        tool: 'claude',
        data: { resources: { skills: 1 } },
      });

      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://open.feishu.cn/open-apis/bot/v2/hook/test',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({
            'Content-Type': 'application/json; charset=utf-8',
          }),
        }),
      );
      expect(mockFetch).toHaveBeenCalledWith(
        'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=test',
        expect.objectContaining({
          method: 'POST',
        }),
      );
    });

    it('should not send to non-matching endpoints', async () => {
      const { sendWebhook } = await import('../webhook.js');

      await sendWebhook('session-stop', {
        tool: 'claude',
        data: {},
      });

      // session-stop is not in either endpoint's events list
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should skip when webhooks are disabled', async () => {
      mockAutoDetectInit.mockResolvedValueOnce({
        localConfig: { repo: { localPath: '/tmp', remote: '' } },
        teamConfig: {
          sharing: {
            webhooks: { enabled: false, endpoints: [] },
          },
        },
      });

      const { sendWebhook } = await import('../webhook.js');

      await sendWebhook('push', {
        tool: 'claude',
        data: {},
      });

      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('logs a delivery that still fails on its last attempt', async () => {
      const { sendWebhook } = await import('../webhook.js');
      const { log } = await import('@teamai/shared/log');
      mockAutoDetectInit.mockResolvedValueOnce(singleEndpointConfig(0));
      mockFetch.mockResolvedValue({ ok: false, status: 503 });

      await sendWebhook('push', { tool: 'claude', data: {} });

      expect(log.warn).toHaveBeenCalledWith('Webhook to https://example.com/hook failed after 1 attempt(s): status 503');
    });

    it('should handle fetch errors gracefully', async () => {
      mockFetch.mockRejectedValueOnce(new Error('Network error'));

      const { sendWebhook } = await import('../webhook.js');

      // Should not throw
      await sendWebhook('push', {
        tool: 'claude',
        data: {},
      });
    });
  });

  describe('loadWebhookConfig', () => {
    it('should return webhook config', async () => {
      const { loadWebhookConfig } = await import('../webhook.js');

      const config = await loadWebhookConfig();

      expect(config.enabled).toBe(true);
      expect(config.endpoints).toHaveLength(2);
      expect(config.endpoints[0].type).toBe('feishu');
      expect(config.endpoints[1].type).toBe('wecom');
    });
  });

  describe('listWebhooks', () => {
    it('should list configured endpoints', async () => {
      const { listWebhooks } = await import('../webhook.js');

      const endpoints = await listWebhooks();

      expect(endpoints).toHaveLength(2);
      expect(endpoints[0].url).toContain('feishu');
      expect(endpoints[0].type).toBe('feishu');
      expect(endpoints[1].type).toBe('wecom');
    });
  });

  function singleEndpointConfig(retries: number, type: 'feishu' | 'wecom' | 'json' = 'json') {
    return {
      localConfig: { repo: { localPath: '/tmp', remote: '' }, username: 'test', scope: 'user' },
      teamConfig: {
        team: 'test',
        sharing: {
          webhooks: {
            enabled: true,
            endpoints: [{ url: 'https://example.com/hook', type, events: ['*'], timeout: 5000, retries }],
          },
        },
      },
    };
  }

  describe('testWebhook', () => {
    it('previews matching endpoints without sending a request or migrating config', async () => {
      const { testWebhook } = await import('../webhook.js');
      const { log } = await import('@teamai/shared/log');

      await testWebhook('https://open.feishu.cn/open-apis/bot/v2/hook/test', { dryRun: true });

      expect(mockAutoDetectInit).toHaveBeenCalledWith(undefined, { dryRun: true });
      expect(log.info).toHaveBeenCalledWith('[dry-run] Would send a test webhook to 1 endpoint(s).');
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it.each(['unmatched URL', 'no configured endpoints'])('previews zero endpoints for %s', async (scenario) => {
      const { testWebhook } = await import('../webhook.js');
      const { log } = await import('@teamai/shared/log');
      if (scenario === 'no configured endpoints') {
        const config = singleEndpointConfig(0);
        config.teamConfig.sharing.webhooks.endpoints = [];
        mockAutoDetectInit.mockResolvedValueOnce(config);
      }

      await testWebhook('https://example.com/unmatched', { dryRun: true });

      expect(mockAutoDetectInit).toHaveBeenCalledWith(undefined, { dryRun: true });
      expect(log.info).toHaveBeenCalledWith('[dry-run] Would send a test webhook to 0 endpoint(s).');
      expect(log.warn).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should send test event to all endpoints', async () => {
      const { testWebhook } = await import('../webhook.js');

      await testWebhook();

      expect(mockFetch).toHaveBeenCalledTimes(2);
    });

    it('reports success only when the endpoint accepts the event', async () => {
      const { testWebhook } = await import('../webhook.js');
      const { log } = await import('@teamai/shared/log');
      mockAutoDetectInit.mockResolvedValueOnce(singleEndpointConfig(0));

      await testWebhook();

      expect(log.success).toHaveBeenCalledWith('Webhook test successful: https://example.com/hook');
      expect(log.error).not.toHaveBeenCalled();
    });

    it('reports failure when a 200 response carries a business error code', async () => {
      const { testWebhook } = await import('../webhook.js');
      const { log } = await import('@teamai/shared/log');
      mockAutoDetectInit.mockResolvedValueOnce(singleEndpointConfig(0, 'wecom'));
      // Feishu/WeCom acknowledge HTTP 200 even for rejected messages.
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ errcode: 40058, errmsg: 'invalid msgtype' }),
      });

      await testWebhook();

      expect(log.success).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledWith('Webhook test failed: https://example.com/hook');
    });

    it('retries a 200 response with a retryable business error code', async () => {
      vi.useFakeTimers();
      try {
        const { testWebhook } = await import('../webhook.js');
        const { log } = await import('@teamai/shared/log');
        mockAutoDetectInit.mockResolvedValueOnce(singleEndpointConfig(1, 'feishu'));
        mockFetch.mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({ code: 19007, msg: 'too many requests' }),
        });

        const run = testWebhook();
        await vi.advanceTimersByTimeAsync(1000);
        await run;

        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(log.warn).toHaveBeenCalledWith(
          'Webhook to https://example.com/hook failed after 2 attempt(s): business code 19007: too many requests',
        );
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports success when a 200 response carries a zero business code', async () => {
      const { testWebhook } = await import('../webhook.js');
      const { log } = await import('@teamai/shared/log');
      mockAutoDetectInit.mockResolvedValueOnce(singleEndpointConfig(0, 'feishu'));
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ code: 0, msg: 'ok' }),
      });

      await testWebhook();

      expect(log.success).toHaveBeenCalledWith('Webhook test successful: https://example.com/hook');
      expect(log.error).not.toHaveBeenCalled();
    });

    it('reports failure when the endpoint keeps answering 5xx', async () => {
      const { testWebhook } = await import('../webhook.js');
      const { log } = await import('@teamai/shared/log');
      mockAutoDetectInit.mockResolvedValueOnce(singleEndpointConfig(0));
      mockFetch.mockResolvedValue({ ok: false, status: 500 });

      const previousExitCode = process.exitCode;
      try {
        process.exitCode = 0;
        await testWebhook();
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = previousExitCode;
      }

      expect(log.success).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledWith('Webhook test failed: https://example.com/hook');
      expect(log.warn).toHaveBeenCalledWith('Webhook to https://example.com/hook failed after 1 attempt(s): status 500');
    });

    it('reports failure on a non-retryable 4xx', async () => {
      const { testWebhook } = await import('../webhook.js');
      const { log } = await import('@teamai/shared/log');
      mockAutoDetectInit.mockResolvedValueOnce(singleEndpointConfig(3));
      mockFetch.mockResolvedValue({ ok: false, status: 404 });

      await testWebhook();

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(log.success).not.toHaveBeenCalled();
      expect(log.error).toHaveBeenCalledWith('Webhook test failed: https://example.com/hook');
    });

    it('retries a timed-out request with backoff and reports failure after the last attempt', async () => {
      vi.useFakeTimers();
      try {
        const { testWebhook } = await import('../webhook.js');
        const { log } = await import('@teamai/shared/log');
        mockAutoDetectInit.mockResolvedValueOnce(singleEndpointConfig(1));
        const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
        mockFetch.mockRejectedValue(abort);

        const run = testWebhook();
        await vi.advanceTimersByTimeAsync(999);
        expect(mockFetch).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        await run;

        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(log.warn).toHaveBeenCalledWith('Webhook to https://example.com/hook failed after 2 attempt(s): timed out after 5000ms');
        expect(log.error).toHaveBeenCalledWith('Webhook test failed: https://example.com/hook');
      } finally {
        vi.useRealTimers();
      }
    });

    it('should send test event to specific endpoint', async () => {
      const { testWebhook } = await import('../webhook.js');

      await testWebhook('https://open.feishu.cn/open-apis/bot/v2/hook/test');

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://open.feishu.cn/open-apis/bot/v2/hook/test',
        expect.anything(),
      );
    });

    it.each([
      { url: 'https://example.com/other', error: 'No webhook endpoint matches https://example.com/other.' },
      { url: '', error: '--url requires a non-blank webhook URL.' },
      { url: '   ', error: '--url requires a non-blank webhook URL.' },
    ])('refuses an invalid target URL ($url) without sending a request', async ({ url, error }) => {
      const { testWebhook } = await import('../webhook.js');
      const { log } = await import('@teamai/shared/log');
      const previousExitCode = process.exitCode;

      try {
        process.exitCode = 0;
        await testWebhook(url);
        expect(process.exitCode).toBe(1);
      } finally {
        process.exitCode = previousExitCode;
      }

      expect(log.error).toHaveBeenCalledWith(error);
      expect(log.warn).not.toHaveBeenCalledWith('No webhook endpoints configured.');
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  // Regression #701: any secret that slips into the outbound payload must be
  // scrubbed before it leaves the machine.
  describe('redaction (#701)', () => {
    it('redacts secret-shaped values from the outbound JSON body', async () => {
      mockAutoDetectInit.mockResolvedValueOnce({
        localConfig: { repo: { localPath: '/tmp', remote: '' }, username: 'test', scope: 'user' },
        teamConfig: {
          team: 'test',
          sharing: {
            webhooks: {
              enabled: true,
              endpoints: [
                { url: 'https://example.test/hook', type: 'json', events: ['*'], timeout: 5000, retries: 0 },
              ],
            },
          },
        },
      });

      const { sendWebhook } = await import('../webhook.js');
      await sendWebhook('skill-use', {
        tool: 'claude',
        data: { blob: 'api_key=SYNTHETIC_SECRET_abcdefghij1234' },
      });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const body = mockFetch.mock.calls[0][1].body as string;
      expect(body).not.toContain('SYNTHETIC_SECRET_abcdefghij1234');
      expect(body).toContain('<REDACTED');
    });
  });

  // Regression #703: a configured secret must reach the request as an
  // X-TeamAI-Signature computed over the exact bytes sent.
  describe('signature (#703)', () => {
    it('signs the outbound body with the configured secret', async () => {
      mockAutoDetectInit.mockResolvedValueOnce({
        localConfig: { repo: { localPath: '/tmp', remote: '' }, username: 'test', scope: 'user' },
        teamConfig: {
          team: 'test',
          sharing: {
            webhooks: {
              enabled: true,
              endpoints: [
                {
                  url: 'https://example.test/hook',
                  type: 'json',
                  secret: 'synthetic-signing-key',
                  events: ['*'],
                  timeout: 5000,
                  retries: 0,
                },
              ],
            },
          },
        },
      });

      const { sendWebhook } = await import('../webhook.js');
      await sendWebhook('skill-use', { tool: 'claude', data: { skillName: 'demo' } });

      expect(mockFetch).toHaveBeenCalledTimes(1);
      const [, init] = mockFetch.mock.calls[0];
      const header = init.headers['X-TeamAI-Signature'] as string | undefined;
      expect(header).toMatch(/^sha256=/);

      const { createHmac } = await import('node:crypto');
      const expected = createHmac('sha256', 'synthetic-signing-key')
        .update(init.body as string)
        .digest('hex');
      expect(header).toBe(`sha256=${expected}`);
    });
  });
});

// Regression #703: getWebhookSharing dropped `secret` and force-overrode
// timeout/retries, so configured signing/backoff never took effect.
describe('getWebhookSharing (#703)', () => {
  it('preserves secret, timeout, and retries from config', async () => {
    const { getWebhookSharing } = await import('../types.js');
    const config = getWebhookSharing({
      sharing: {
        webhooks: {
          enabled: true,
          endpoints: [
            {
              url: 'https://example.test/hook',
              type: 'json',
              secret: 'synthetic-signing-key',
              events: ['skill-use'],
              timeout: 123,
              retries: 0,
            },
          ],
        },
      },
    });

    expect(config.endpoints).toHaveLength(1);
    const ep = config.endpoints[0];
    expect(ep.secret).toBe('synthetic-signing-key');
    expect(ep.timeout).toBe(123);
    expect(ep.retries).toBe(0);
    expect(ep.events).toEqual(['skill-use']);
  });

  it('applies defaults when optional fields are omitted', async () => {
    const { getWebhookSharing } = await import('../types.js');
    const config = getWebhookSharing({
      sharing: {
        webhooks: {
          enabled: true,
          endpoints: [{ url: 'https://example.test/hook', type: 'json' }],
        },
      },
    });

    const ep = config.endpoints[0];
    expect(ep.secret).toBeUndefined();
    expect(ep.timeout).toBe(5000);
    expect(ep.retries).toBe(3);
    expect(ep.events).toContain('push');
  });
});
