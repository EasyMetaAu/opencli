import { beforeEach, describe, expect, it, vi } from 'vitest';

const { MockWebSocket } = vi.hoisted(() => {
  class MockWebSocket {
    static OPEN = 1;
    readyState = 1;
    private handlers = new Map<string, Array<(...args: unknown[]) => void>>();

    constructor(_url: string) {
      queueMicrotask(() => this.emit('open'));
    }

    on(event: string, handler: (...args: unknown[]) => void): void {
      const handlers = this.handlers.get(event) ?? [];
      handlers.push(handler);
      this.handlers.set(event, handlers);
    }

    send(_message: string): void {}

    close(): void {
      this.readyState = 3;
    }

    private emit(event: string, ...args: unknown[]): void {
      for (const handler of this.handlers.get(event) ?? []) {
        handler(...args);
      }
    }
  }

  return { MockWebSocket };
});

vi.mock('ws', () => ({
  WebSocket: MockWebSocket,
}));

import { CDPBridge, __test__ } from './cdp.js';

describe('CDPBridge cookies', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  it('filters cookies by actual domain match instead of substring match', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');

    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue({
      cookies: [
        { name: 'good', value: '1', domain: '.example.com' },
        { name: 'exact', value: '2', domain: 'example.com' },
        { name: 'bad', value: '3', domain: 'notexample.com' },
      ],
    });

    const page = await bridge.connect();
    const cookies = await page.getCookies({ domain: 'example.com' });

    expect(cookies).toEqual([
      { name: 'good', value: '1', domain: '.example.com' },
      { name: 'exact', value: '2', domain: 'example.com' },
    ]);
  });

  it('exposes native input helpers on direct CDP pages', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');

    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockResolvedValue({});

    const page = await bridge.connect();
    send.mockClear();

    expect(page.nativeType).toBeTypeOf('function');
    expect(page.nativeKeyPress).toBeTypeOf('function');
    expect(page.nativeClick).toBeTypeOf('function');
    expect(page.handleJavaScriptDialog).toBeTypeOf('function');
    expect(page.cdp).toBeTypeOf('function');

    await page.nativeType!('hello');
    await page.nativeKeyPress!('a', ['Ctrl']);
    await page.nativeClick!(10, 20);
    await page.handleJavaScriptDialog!(true, 'ok');
    await page.cdp!('Page.getLayoutMetrics', {});

    expect(send.mock.calls).toEqual([
      ['Input.insertText', { text: 'hello' }],
      ['Input.dispatchKeyEvent', { type: 'keyDown', key: 'a', modifiers: 2 }],
      ['Input.dispatchKeyEvent', { type: 'keyUp', key: 'a', modifiers: 2 }],
      ['Input.dispatchMouseEvent', { type: 'mouseMoved', x: 10, y: 20 }],
      ['Input.dispatchMouseEvent', { type: 'mousePressed', x: 10, y: 20, button: 'left', clickCount: 1 }],
      ['Input.dispatchMouseEvent', { type: 'mouseReleased', x: 10, y: 20, button: 'left', clickCount: 1 }],
      ['Page.handleJavaScriptDialog', { accept: true, promptText: 'ok' }],
      ['Page.getLayoutMetrics', {}],
    ]);
  });

  it('reports safe Runtime.evaluate coordinates without echoing the expression', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');

    const bridge = new CDPBridge();
    vi.spyOn(bridge, 'send').mockResolvedValue({
      exceptionDetails: {
        lineNumber: 4,
        columnNumber: 9,
        exception: { description: "SyntaxError: Unexpected token '??'" },
      },
    });

    const page = await bridge.connect();
    const secretExpression = 'privateTitle ?? privateDescription';
    const error = await page.evaluate(secretExpression).catch((caught) => caught as Error);

    expect(error.message).toBe("Evaluate error (line=5 column=10): SyntaxError: Unexpected token '??'");
    expect(error.message).not.toContain(secretExpression);
  });

  it('uses the view capture path for an explicit screenshot viewport', async () => {
    vi.stubEnv('OPENCLI_CDP_ENDPOINT', 'ws://127.0.0.1:9222/devtools/page/1');

    const bridge = new CDPBridge();
    const send = vi.spyOn(bridge, 'send').mockResolvedValue({ data: 'png' });
    const page = await bridge.connect();
    send.mockClear();

    await page.screenshot({ width: 1280, height: 720 });

    expect(send.mock.calls).toEqual([
      ['Emulation.setDeviceMetricsOverride', {
        mobile: false,
        width: 1280,
        height: 720,
        deviceScaleFactor: 1,
      }],
      ['Page.captureScreenshot', {
        format: 'png',
        quality: undefined,
        fromSurface: false,
        optimizeForSpeed: true,
        captureBeyondViewport: false,
      }],
      ['Emulation.clearDeviceMetricsOverride'],
    ]);
  });
});

describe('CDPBridge strict target selection', () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
  });

  const target = (overrides: Record<string, unknown> = {}) => ({
    id: 'target-1',
    type: 'page',
    title: 'TikTok Studio',
    url: 'https://www.tiktok.com/tiktokstudio/upload',
    webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/target-1',
    ...overrides,
  });

  it('selects only the requested page target whose URL host matches', () => {
    vi.stubEnv('OPENCLI_CDP_TARGET', 'tiktok.com');

    expect(__test__.selectCDPTarget([
      target({ id: 'other' }),
      target(),
    ], 'target-1')).toMatchObject({ id: 'target-1' });
  });

  it('fails closed when the requested id is missing, not a page, or has the wrong host', () => {
    vi.stubEnv('OPENCLI_CDP_TARGET', 'tiktok.com');

    expect(__test__.selectCDPTarget([target()], 'missing')).toBeUndefined();
    expect(__test__.selectCDPTarget([target({ type: 'service_worker' })], 'target-1')).toBeUndefined();
    expect(__test__.selectCDPTarget([target({ url: 'https://not-tiktok.example/upload' })], 'target-1')).toBeUndefined();
  });

  it('classifies only bounded network failure categories', () => {
    expect(__test__.classifyNetworkFailure('net::ERR_PROXY_CONNECTION_FAILED')).toBe('proxy');
    expect(__test__.classifyNetworkFailure('net::ERR_TUNNEL_CONNECTION_FAILED')).toBe('tunnel');
    expect(__test__.classifyNetworkFailure('net::ERR_NAME_NOT_RESOLVED')).toBe('dns');
    expect(__test__.classifyNetworkFailure('net::ERR_CONNECTION_RESET')).toBe('reset');
    expect(__test__.classifyNetworkFailure('net::ERR_ABORTED', true)).toBe('aborted');
    expect(__test__.classifyNetworkFailure('unmapped browser failure')).toBe('other');
  });

  it('emits only allowlisted stable network error codes', () => {
    expect(__test__.classifyNetworkError('net::ERR_CONNECTION_RESET')).toEqual({
      failureKind: 'reset',
      errorCode: 'ERR_CONNECTION_RESET',
    });
    expect(__test__.classifyNetworkError('proxy-password leaked in raw browser text')).toEqual({
      failureKind: 'proxy',
      errorCode: 'ERR_OTHER',
    });
    expect(__test__.classifyNetworkError(undefined, true)).toEqual({
      failureKind: 'aborted',
      errorCode: 'ERR_ABORTED',
    });
  });

  it('extracts page target ids without accepting browser sockets', () => {
    expect(__test__.targetIdFromWebSocketUrl('ws://127.0.0.1/devtools/page/target-1')).toBe('target-1');
    expect(__test__.targetIdFromWebSocketUrl('ws://127.0.0.1/devtools/browser/browser-1')).toBeUndefined();
  });

  it('reconnects using the selected target id and rejects identity drift', async () => {
    const bridge = new CDPBridge();
    const internal = bridge as unknown as {
      _lastEndpoint: string;
      _selectedTargetId: string;
      _forcedTargetId?: string;
      _lastConnectOptions?: Record<string, unknown>;
    };
    internal._lastEndpoint = 'http://127.0.0.1:9222';
    internal._selectedTargetId = 'target-1';
    internal._lastConnectOptions = { timeout: 10 };
    vi.spyOn(bridge, 'close').mockResolvedValue();
    const connect = vi.spyOn(bridge, 'connect').mockImplementation(async () => {
      expect(internal._forcedTargetId).toBe('target-1');
      internal._selectedTargetId = 'target-1';
      return {} as never;
    });

    await expect(bridge.reconnectSameTarget()).resolves.toBeUndefined();
    expect(connect).toHaveBeenCalledWith(expect.objectContaining({ cdpEndpoint: 'http://127.0.0.1:9222' }));

    connect.mockImplementation(async () => {
      internal._selectedTargetId = 'different-target';
      return {} as never;
    });
    await expect(bridge.reconnectSameTarget()).rejects.toThrow(/different target/);
  });
});
