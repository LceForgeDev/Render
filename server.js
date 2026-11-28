const http = require("http");
const WebSocket = require("ws");

const PORT = process.env.PORT || 10000;
const MAGIC_HEADER = 0x4D435056;
const CIPHER_KEY = 0xA7;
const PACKET_SIZE = 51;

function cryptPacket(buf) {
  const out = Buffer.from(buf);
  let rolling = CIPHER_KEY;
  for (let i = 0; i < out.length; i++) {
    out[i] ^= rolling;
    rolling = ((rolling * 31 + 17) ^ (i & 0xff)) & 0xff;
  }
  return out;
}

function makePacket(fields) {
  const buf = Buffer.alloc(PACKET_SIZE);
  buf.writeUInt32LE(MAGIC_HEADER, 0);
  buf.writeUInt32LE((fields.senderId || 0) >>> 0, 4);
  buf.writeUInt32LE((fields.instanceId || 0) >>> 0, 8);
  buf.writeUInt8((fields.type || 0) & 0xff, 12);
  buf.writeUInt8((fields.mode || 0) & 0xff, 13);
  buf.writeUInt8((fields.mapId || 1) & 0xff, 14);
  buf.writeUInt8((fields.slot || 0) & 0xff, 15);
  buf.writeFloatLE(fields.x || 0, 16);
  buf.writeFloatLE(fields.y || 0, 20);
  buf.writeFloatLE(fields.z || 0, 24);
  buf.writeFloatLE(fields.yaw || 0, 28);
  buf.writeFloatLE(fields.pitch || 0, 32);
  buf.writeFloatLE(fields.hp ?? 20, 36);
  buf.writeFloatLE(fields.absorb || 0, 40);
  buf.writeUInt8((fields.flags || 0) & 0xff, 44);
  buf.writeUInt8((fields.wins || 0) & 0xff, 45);
  buf.writeFloatLE(fields.damageDealt || 0, 46);
  buf.writeUInt8((fields.hitFlags || 0) & 0xff, 50);
  return cryptPacket(buf);
}

function sendSafe(ws, data) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(data);
    } catch (_) {}
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("MCPvP Relay Online");
});

const wss = new WebSocket.Server({ server });

let nextPlayerId = 100;
let duelQueue = [];
const ffaClients = new Set();

function cleanupClient(ws) {
  duelQueue = duelQueue.filter((c) => c !== ws && c.readyState === WebSocket.OPEN);
  if (ffaClients.has(ws)) {
    ffaClients.delete(ws);
    const leaveRaw = makePacket({ senderId: ws.playerId, type: 7, mode: 3 });
    for (const other of ffaClients) {
      sendSafe(other, leaveRaw);
    }
  }
  if (ws.opponent) {
    const opp = ws.opponent;
    ws.opponent = null;
    opp.opponent = null;
    const leaveRaw = makePacket({ senderId: ws.playerId, type: 7, mode: 2 });
    sendSafe(opp, leaveRaw);
  }
}

wss.on("connection", (ws) => {
  ws.playerId = ++nextPlayerId;
  ws.isAlive = true;
  ws.opponent = null;
  ws.mode = 0;

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (raw) => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    if (buf.length < 16) return;

    const dec = cryptPacket(buf);
    const magic = dec.readUInt32LE(0);
    if (magic !== MAGIC_HEADER) return;

    const type = dec.readUInt8(12);
    const mode = dec.readUInt8(13);

    // Перезаписываем senderId реальным ID игрока на сервере
    dec.writeUInt32LE(ws.playerId >>> 0, 4);
    const reEncrypted = cryptPacket(dec);

    // Поиск матча (type == 10)
    if (type === 10) {
      if (mode === 3) {
        // FFA Арена (карта 16)
        ws.mode = 3;
        ffaClients.add(ws);
        sendSafe(
          ws,
          makePacket({
            senderId: ws.playerId,
            type: 4,
            mode: 3,
            mapId: 16,
            slot: 0,
          })
        );
      } else if (mode === 2) {
        // Дуэль 1v1
        if (ws.opponent && ws.opponent.readyState === WebSocket.OPEN) return;

        duelQueue = duelQueue.filter((c) => c !== ws && c.readyState === WebSocket.OPEN);
        if (duelQueue.length > 0) {
          const p1 = duelQueue.shift();
          const p2 = ws;
          const mapId = Math.floor(Math.random() * 15) + 1;

          p1.opponent = p2;
          p2.opponent = p1;
          p1.mode = 2;
          p2.mode = 2;

          sendSafe(p1, makePacket({ senderId: p1.playerId, type: 4, mode: 2, mapId, slot: 1 }));
          sendSafe(p2, makePacket({ senderId: p2.playerId, type: 4, mode: 2, mapId, slot: 0 }));
        } else {
          duelQueue.push(ws);
        }
      }
      return;
    }

    // Выход из матча (type == 7)
    if (type === 7) {
      cleanupClient(ws);
      return;
    }

    // Пересылка игровых пакетов (Sync=1, Hit=2, Reset=3, Proj=5, Death=6, AdminCmd=99)
    if (ws.mode === 3) {
      for (const other of ffaClients) {
        if (other !== ws) sendSafe(other, reEncrypted);
      }
    } else if (ws.mode === 2 && ws.opponent) {
      sendSafe(ws.opponent, reEncrypted);
    }
  });

  ws.on("close", () => cleanupClient(ws));
  ws.on("error", () => cleanupClient(ws));
});

// Проверка живых соединений каждые 25 сек
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      cleanupClient(ws);
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch (_) {}
  }
}, 25000);

server.listen(PORT, () => {
  console.log(`MCPvP Relay Server listening on port ${PORT}`);
});
