import type { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { StreamingWsHandler } from './streaming-ws-handler.js';
import type { WsSocket } from './streaming-ws-registry.js';
import { WS_OPEN } from './streaming-ws-registry.js';
import type { TerminalSocket, TerminalWsHandler } from '../../harness/terminal/terminal-ws-handler.js';
import type { TerminalHostHandler } from '../../harness/terminal/terminal-host-handler.js';
import { HOST_FRAME_MAX_BYTES } from '../../harness/terminal/local-terminal-relay.js';
import { resolveIp } from '../../audit/audit.interceptor.js';
import { startWsIdleWatch } from './ws-idle-watch.js';

export interface AttachWebSocketDeps {
  handler: StreamingWsHandler;
  idleTimeoutMs?: number;
  terminalHandler: TerminalWsHandler;
  terminalIdleTimeoutMs?: number;
  /** 终端主机通道（技术方案 2026-11-18 §4.5）：Electron 主进程 / mao-agent 的 PTY 连接。 */
  terminalHostHandler?: TerminalHostHandler;
  terminalHostIdleTimeoutMs?: number;
}

export async function attachWebSocket(app: FastifyInstance, deps: AttachWebSocketDeps): Promise<void> {
  await app.register(websocket, {
    options: {
      // 浏览器直播超清 JPEG 上限 2 MiB；二进制帧仅加 12 字节头，legacy JSON
      // 还需 base64 膨胀，故共享 WebSocket 插件统一留 4 MiB。
      maxPayload: 4 * 1024 * 1024,
    },
  });
  const idleTimeoutMs = deps.idleTimeoutMs ?? 90_000;
  const terminalIdleTimeoutMs = deps.terminalIdleTimeoutMs ?? 90_000;
  const terminalHostIdleTimeoutMs = deps.terminalHostIdleTimeoutMs ?? 90_000;

  app.get('/ws/stream', { websocket: true }, (socket) => {
    const wrapped: WsSocket = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      get readyState() { return socket.readyState === socket.OPEN ? WS_OPEN : socket.readyState; },
      send(data: string | Buffer) { socket.send(data); },
      close(code?: number, reason?: string) { socket.close(code, reason); },
      ping() { socket.ping(); },
    };
    // 空闲看护（ws-idle-watch.ts 顶部注释记录了 2026-11-29 挂起断连缺陷的全链路）：
    // 服务端周期发协议层 ping 保活零入站连接（挂起中的 sidecar runner 没有
    // 应用层心跳），死连接收不到 pong 仍按 idleTimeoutMs 回收
    const idleWatch = startWsIdleWatch(socket, { idleTimeoutMs });
    socket.on('message', (raw: Buffer | string, isBinary?: boolean) => {
      idleWatch.noteActivity();
      // ws 8：二参回调 (data, isBinary)。文本帧 data 可能为 Buffer、二进制恒 Buffer；
      // isBinary 是权威判据，缺省（旧签名）时按类型推断兜底
      const binary = isBinary ?? (typeof raw !== 'string');
      if (binary) {
        // 直播二进制帧（方案 2026-11-28 §6.2）：交 handler 直收，不再 toString + JSON.parse。
        // processBinaryMessage 全同步——与 meta 文本帧同轮处理，meta→binary 入队相邻保序
        deps.handler.processBinaryMessage(wrapped, typeof raw === 'string' ? Buffer.from(raw, 'utf8') : (raw as Buffer));
        return;
      }
      const text = typeof raw === 'string' ? raw : (raw as Buffer).toString('utf8');
      // 不 await 以免阻塞收包；处理顺序由 handler 内部保证：auth/runner_auth 走
      // authInFlight 排队，browser_live_input 按连接 FIFO（按键配对语义所需），
      // 其余帧类型并发处理（cancel 依赖插队打断在途 handler，不能全连接串行）
      void deps.handler.handleTextMessage(wrapped, text);
    });
    socket.on('close', () => {
      idleWatch.stop();
      deps.handler.afterConnectionClosed(wrapped);
    });
    socket.on('error', () => {
      idleWatch.stop();
      deps.handler.handleTransportError(wrapped);
    });
  });

  // 云端终端通道：必须与 /ws/stream 同 scope 且在 register(websocket) 之后声明
  // （@fastify/websocket 是 fastify-plugin 包装，二次 register 会 FST_ERR_DEC_ALREADY_PRESENT）。
  app.get('/ws/terminal', { websocket: true }, (socket, request) => {
    const ip = resolveIp(request.headers as Record<string, string | string[] | undefined>, request.ip) ?? null;
    const wrapped: TerminalSocket = {
      id: `term-ws-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      get readyState() { return socket.readyState === socket.OPEN ? WS_OPEN : socket.readyState; },
      get bufferedAmount() { return socket.bufferedAmount ?? 0; },
      ip,
      send(data: string) { socket.send(data); },
      close(code?: number, reason?: string) { socket.close(code, reason); },
    };
    let lastActivity = Date.now();
    const idleTimer = setInterval(() => {
      if (Date.now() - lastActivity > terminalIdleTimeoutMs) {
        socket.close(1001, 'idle timeout');
      }
    }, 15_000);
    socket.on('message', (raw: Buffer | string) => {
      lastActivity = Date.now();
      const text = typeof raw === 'string' ? raw : raw.toString('utf8');
      void deps.terminalHandler.handleTextMessage(wrapped, text);
    });
    socket.on('close', () => {
      clearInterval(idleTimer);
      deps.terminalHandler.afterConnectionClosed(wrapped);
    });
    socket.on('error', () => {
      clearInterval(idleTimer);
      deps.terminalHandler.handleTransportError(wrapped);
    });
    socket.on('pong', () => { lastActivity = Date.now(); });
  });

  // 终端主机通道：PTY 跑在绑定设备的 Electron 主进程 / mao-agent 进程上，服务器只登记转发。
  // 与另外两条路由同 scope；空闲 90 秒（主机每 10 秒 ping 刷新）。
  if (deps.terminalHostHandler != null) {
    const hostHandler = deps.terminalHostHandler;
    app.get('/ws/terminal-host', { websocket: true }, (socket) => {
      const wrapped: TerminalSocket = {
        id: `term-host-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        get readyState() { return socket.readyState === socket.OPEN ? WS_OPEN : socket.readyState; },
        get bufferedAmount() { return socket.bufferedAmount ?? 0; },
        send(data: string) { socket.send(data); },
        close(code?: number, reason?: string) { socket.close(code, reason); },
      };
      let lastActivity = Date.now();
      const idleTimer = setInterval(() => {
        if (Date.now() - lastActivity > terminalHostIdleTimeoutMs) {
          socket.close(1001, 'idle timeout');
        }
      }, 15_000);
      socket.on('message', (raw: Buffer | string) => {
        lastActivity = Date.now();
        // 单帧上限 256KB（低于本路由 1MB 传输上限）：超限直接按主机断开处理（§4.5），
        // 避免一个异常帧拆掉连接后状态不清
        const size = typeof raw === 'string' ? Buffer.byteLength(raw, 'utf8') : raw.length;
        if (size > HOST_FRAME_MAX_BYTES) {
          socket.close(1009, 'frame too large');
          return;
        }
        const text = typeof raw === 'string' ? raw : raw.toString('utf8');
        void hostHandler.handleTextMessage(wrapped, text);
      });
      socket.on('close', () => {
        clearInterval(idleTimer);
        hostHandler.afterConnectionClosed(wrapped);
      });
      socket.on('error', () => {
        clearInterval(idleTimer);
        hostHandler.handleTransportError(wrapped);
      });
      socket.on('pong', () => { lastActivity = Date.now(); });
    });
  }
}
