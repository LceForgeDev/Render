const http = require("http");
const crypto = require("crypto");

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

// Упаковка бинарного WebSocket-фрейма (RFC 6455, opcode 0x82)
function encodeWsBinaryFrame(payload) {
  const len = payload.length;
  if (len < 126) {
    const frame = Buffer.alloc(2 + len);
    frame[0] = 0x82;
    frame[1] = len;
    payload.copy(frame, 2);
    return frame;
  }
  const frame = Buffer.alloc(4 + len);
  frame[0] = 0x82;
  frame[1] = 126;
  frame.writeUInt16BE(len, 2);
  payload.copy(frame, 4);
  return frame;
}

function sendSafe(client, payloadBuf) {
  if (client && client.socket && !client.socket.destroyed && client.socket.writable) {
    try {
      client.socket.write(encodeWsBinaryFrame(payloadBuf));
    } catch (_) {}
  }
}

let nextPlayerId = 100;
let duelQueue = [];
const ffaClients = new Set();

function cleanupClient(client) {
  duelQueue = duelQueue.filter((c) => c !== client && c.socket && !c.socket.destroyed);
  if (ffaClients.has(client)) {
    ffaClients.delete(client);
    const leaveRaw = makePacket({ senderId: client.playerId, type: 7, mode: 3 });
    for (const other of ffaClients) sendSafe(other, leaveRaw);
  }
  if (client.opponent) {
    const opp = client.opponent;
    client.opponent = null;
    opp.opponent = null;
    const leaveRaw = makePacket({ senderId: client.playerId, type: 7, mode: 2 });
    sendSafe(opp, leaveRaw);
  }
}

function handleGamePacket(client, rawPayload) {
  if (rawPayload.length < 16) return;
  const dec = cryptPacket(rawPayload);
  if (dec.readUInt32LE(0) !== MAGIC_HEADER) return;

  const type = dec.readUInt8(12);
  const mode = dec.readUInt8(13);

  dec.writeUInt32LE(client.playerId >>> 0, 4);
  const reEncrypted = cryptPacket(dec);

  if (type === 10) {
    if (mode === 3) {
      client.mode = 3;
      ffaClients.add(client);
      sendSafe(client, makePacket({ senderId: client.playerId, type: 4, mode: 3, mapId: 16, slot: 0 }));
    } else if (mode === 2) {
      if (client.opponent && !client.opponent.socket.destroyed) return;
      duelQueue = duelQueue.filter((c) => c !== client && !c.socket.destroyed);
      if (duelQueue.length > 0) {
        const p1 = duelQueue.shift();
        const p2 = client;
        const mapId = Math.floor(Math.random() * 15) + 1;
        p1.opponent = p2;
        p2.opponent = p1;
        p1.mode = 2;
        p2.mode = 2;
        sendSafe(p1, makePacket({ senderId: p1.playerId, type: 4, mode: 2, mapId, slot: 1 }));
        sendSafe(p2, makePacket({ senderId: p2.playerId, type: 4, mode: 2, mapId, slot: 0 }));
      } else {
        duelQueue.push(client);
      }
    }
    return;
  }

  if (type === 7) {
    cleanupClient(client);
    return;
  }

  if (client.mode === 3) {
    for (const other of ffaClients) {
      if (other !== client) sendSafe(other, reEncrypted);
    }
  } else if (client.mode === 2 && client.opponent) {
    sendSafe(client.opponent, reEncrypted);
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("MCPvP Relay Online v2");
});

// Прямой перехват WebSocket Upgrade на уровне HTTP-сервера
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }

  const acceptKey = crypto
    .createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");

  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\n" +
    "Connection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${acceptKey}\r\n\r\n`
  );

  const client = {
    playerId: ++nextPlayerId,
    socket,
    opponent: null,
    mode: 0,
    buf: Buffer.alloc(0),
  };

  socket.on("data", (chunk) => {
    client.buf = Buffer.concat([client.buf, chunk]);
    while (client.buf.length >= 2) {
      const opcode = client.buf[0] & 0x0f;
      const masked = (client.buf[1] & 0x80) !== 0;
      let payloadLen = client.buf[1] & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (client.buf.length < 4) break;
        payloadLen = client.buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        socket.destroy();
        return;
      }

      const maskLen = masked ? 4 : 0;
      const totalLen = offset + maskLen + payloadLen;
      if (client.buf.length < totalLen) break;

      const payload = Buffer.alloc(payloadLen);
      if (masked) {
        const mask = client.buf.subarray(offset, offset + 4);
        const rawData = client.buf.subarray(offset + 4, totalLen);
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = rawData[i] ^ mask[i & 3];
        }
      } else {
        client.buf.copy(payload, 0, offset, totalLen);
      }

      client.buf = client.buf.subarray(totalLen);

      if (opcode === 0x8) {
        cleanupClient(client);
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        // Pong на Ping клиента
        const pong = Buffer.alloc(2 + payloadLen);
        pong[0] = 0x8a;
        pong[1] = payloadLen;
        payload.copy(pong, 2);
        try { socket.write(pong); } catch (_) {}
        continue;
      }
      if (opcode === 0x2 || opcode === 0x1) {
        handleGamePacket(client, payload);
      }
    }
  });

  socket.on("close", () => cleanupClient(client));
  socket.on("error", () => cleanupClient(client));
});

server.listen(PORT, () => {
  console.log(`MCPvP Native WS Server listening on port ${PORT}`);
});
