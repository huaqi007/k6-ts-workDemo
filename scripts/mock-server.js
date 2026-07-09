// CI Mock API Server — 最小化实现，无需 npm install
// 启动: node scripts/mock-server.js
//
// HTTP:  health / ticker / order (已有)
// WS:    ws://localhost:8080/ws  — 深度快照推送 + ping/pong
const http = require('http');
const crypto = require('crypto');

const PORT = 8080;

// ============================================================================
// 工具函数
// ============================================================================
function randomPrice(base) {
  return Math.round(base * (0.98 + Math.random() * 0.04) * 100) / 100;
}

function randomDepth(base) {
  const bids = [];
  const asks = [];
  for (let i = 0; i < 5; i++) {
    bids.push([(base * (1 - (i + 1) * 0.001 + Math.random() * 0.002)).toFixed(2), (Math.random() * 2 + 0.1).toFixed(4)]);
    asks.push([(base * (1 + (i + 1) * 0.001 + Math.random() * 0.002)).toFixed(2), (Math.random() * 2 + 0.1).toFixed(4)]);
  }
  return { bids, asks, timestamp: Date.now() };
}

// ============================================================================
// HTTP 路由
// ============================================================================
function handleHTTP(req, res) {
  res.setHeader('Content-Type', 'application/json');

  if (req.method === 'GET' && req.url === '/api/v1/health') {
    res.writeHead(200);
    return res.end(JSON.stringify({ status: 'ok' }));
  }

  if (req.method === 'GET' && req.url.startsWith('/api/v1/ticker/')) {
    const symbol = req.url.split('/').pop();
    res.writeHead(200);
    return res.end(JSON.stringify({ symbol, price: randomPrice(65000), timestamp: Date.now() }));
  }

  if (req.method === 'POST' && req.url === '/api/v1/order') {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (Math.random() < 0.05) {
        res.writeHead(500);
        return res.end(JSON.stringify({ error: 'Internal server error' }));
      }
      try {
        const order = JSON.parse(body);
        res.writeHead(200);
        res.end(JSON.stringify({
          orderId: `order-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          symbol: order.symbol || 'BTC-USDT', status: 'NEW', filledQty: 0,
        }));
      } catch (e) {
        res.writeHead(400);
        res.end(JSON.stringify({ code: 'INVALID_JSON' }));
      }
    });
    return;
  }

  res.writeHead(404);
  res.end(JSON.stringify({ error: 'Not found' }));
}

// ============================================================================
// WebSocket 实现（RFC 6455 最小子集，纯 Node.js 内置模块）
// ============================================================================

// ── 帧操作码 ──
const OP_TEXT = 0x1;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xA;

// ── 编/解码帧 ──
function encodeFrame(opcode, payload) {
  const payloadBytes = Buffer.from(payload, 'utf-8');
  const len = payloadBytes.length;
  const head = [0x80 | opcode]; // FIN=1

  if (len < 126) {
    head.push(len);
  } else if (len < 65536) {
    head.push(126, (len >> 8) & 0xFF, len & 0xFF);
  } else {
    head.push(127);
    for (let i = 7; i >= 0; i--) head.push((len >> (i * 8)) & 0xFF);
  }

  return Buffer.concat([Buffer.from(head), payloadBytes]);
}

function decodeFrame(data) {
  if (data.length < 2) return null;

  const opcode = data[0] & 0x0F;
  const masked = (data[1] & 0x80) !== 0;
  let payloadLen = data[1] & 0x7F;
  let offset = 2;

  if (payloadLen === 126) { offset += 2; payloadLen = (data[2] << 8) | data[3]; }
  else if (payloadLen === 127) { offset += 8; /* 仅支持小帧 */ payloadLen = data.length - offset; }

  if (data.length < offset + payloadLen) return null;

  let maskKey = null;
  if (masked) { maskKey = data.slice(offset, offset + 4); offset += 4; }

  const payload = data.slice(offset, offset + payloadLen);
  if (masked && maskKey) {
    for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
  }

  return { opcode, payload: payload.toString('utf-8'), length: offset + payloadLen };
}

// ── WS 握手 ──
function wsHandshake(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key) return false;

  const accept = crypto
    .createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');

  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n'
  );
  return true;
}

// ── WS 连接管理 ──
class WSConnection {
  constructor(socket, id) {
    this.socket = socket;
    this.id = id;
    this.subscriptions = new Set();
    this.buffer = Buffer.alloc(0);
    this.interval = null;
    this.alive = true;
  }

  send(msg) {
    try {
      this.socket.write(encodeFrame(OP_TEXT, msg));
    } catch (e) { /* socket closed */ }
  }

  startPush() {
    this.interval = setInterval(() => {
      if (!this.alive || this.subscriptions.size === 0) return;
      // 为每个订阅的 symbol 推送深度快照
      for (const sub of this.subscriptions) {
        const symbol = sub.replace('@depth', '').toUpperCase();
        const basePrice = { 'BTCUSDT': 65000, 'ETHUSDT': 3400, 'SOLUSDT': 140 }[symbol] || 100;
        const depth = randomDepth(basePrice);
        depth.symbol = symbol;
        depth.channel = sub;
        this.send(JSON.stringify(depth));
      }
    }, 100);
  }

  handleFrame(frame) {
    if (!frame) return;
    switch (frame.opcode) {
      case OP_TEXT: {
        try {
          const msg = JSON.parse(frame.payload);
          console.log(`[WS:${this.id}] <= ${frame.payload.slice(0, 120)}`);
          if (msg.method === 'SUBSCRIBE' && Array.isArray(msg.params)) {
            msg.params.forEach((p) => this.subscriptions.add(p));
            const reply = JSON.stringify({ method: 'SUBSCRIBED', params: [...this.subscriptions], id: msg.id });
            this.send(reply);
            console.log(`[WS:${this.id}] => subscribed: ${[...this.subscriptions].join(', ')}`);
          }
        } catch (e) {
          console.log(`[WS:${this.id}] <= (non-json) ${frame.payload.slice(0, 120)}`);
        }
        break;
      }
      case OP_PING: {
        this.socket.write(encodeFrame(OP_PONG, frame.payload));
        console.log(`[WS:${this.id}] <= ping => pong`);
        break;
      }
      case OP_CLOSE: {
        this.alive = false;
        console.log(`[WS:${this.id}] <= close`);
        break;
      }
      case OP_PONG: {
        console.log(`[WS:${this.id}] <= pong (heartbeat)`);
        break;
      }
    }
  }
}

// ── WS 入口 ──
const wsConnections = new Map();
let wsIdCounter = 0;

function handleWSUpgrade(req, socket, head) {
  if (req.url !== '/ws') return;

  if (!wsHandshake(req, socket)) {
    socket.destroy();
    return;
  }

  const id = ++wsIdCounter;
  const conn = new WSConnection(socket, id);
  wsConnections.set(id, conn);
  console.log(`[WS:${id}] connected`);

  conn.startPush();

  // 服务端每 30s 主动发一次 ping
  const pingTimer = setInterval(() => {
    if (!conn.alive) return;
    try { socket.write(encodeFrame(OP_PING, 'heartbeat')); } catch (_) {}
  }, 30000);

  socket.on('data', (chunk) => {
    conn.buffer = Buffer.concat([conn.buffer, chunk]);
    // 循环解析帧（可能粘包）
    while (conn.buffer.length >= 2) {
      const frame = decodeFrame(conn.buffer);
      if (!frame) break; // 帧不完整，等更多数据
      conn.handleFrame(frame);
      conn.buffer = conn.buffer.slice(frame.length);
      if (!conn.alive) break;
    }
  });

  socket.on('close', () => {
    clearInterval(pingTimer);
    clearInterval(conn.interval);
    wsConnections.delete(id);
    console.log(`[WS:${id}] disconnected`);
  });

  socket.on('error', (e) => {
    console.log(`[WS:${id}] error: ${e.message}`);
    socket.destroy();
  });
}

// ============================================================================
// 启动
// ============================================================================
const server = http.createServer(handleHTTP);
server.on('upgrade', handleWSUpgrade);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Mock API running on http://0.0.0.0:${PORT}`);
  console.log(`WebSocket endpoint:    ws://localhost:${PORT}/ws`);
});
