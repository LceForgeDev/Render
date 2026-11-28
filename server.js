const http = require("http");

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

let nextPlayerId = 100;
// instanceId -> { playerId, mode, opponentId, outbox: Buffer[], lastSeen: number }
const sessions = new Map();
let duelQueue = [];

function getOrCreateSession(instanceId) {
  let s = sessions.get(instanceId);
  if (!s) {
    s = {
      playerId: ++nextPlayerId,
      instanceId,
      mode: 0,
      opponentId: 0,
      outbox: [],
      lastSeen: Date.now(),
    };
    sessions.set(instanceId, s);
  }
  s.lastSeen = Date.now();
  return s;
}

function pushToSession(targetId, pktBuf) {
  for (const s of sessions.values()) {
    if (s.playerId === targetId) {
      if (s.outbox.length < 128) s.outbox.push(pktBuf);
      break;
    }
  }
}

function cleanupSession(s) {
  duelQueue = duelQueue.filter((id) => id !== s.playerId);
  if (s.mode === 3) {
    const leavePkt = makePacket({ senderId: s.playerId, type: 7, mode: 3 });
    for (const other of sessions.values()) {
      if (other.playerId !== s.playerId && other.mode === 3) {
        if (other.outbox.length < 128) other.outbox.push(leavePkt);
      }
    }
  } else if (s.mode === 2 && s.opponentId) {
    pushToSession(s.opponentId, makePacket({ senderId: s.playerId, type: 7, mode: 2 }));
    for (const other of sessions.values()) {
      if (other.playerId === s.opponentId) other.opponentId = 0;
    }
  }
  sessions.delete(s.instanceId);
}

// Очистка неактивных игроков раз в 5 секунд
setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) {
    if (now - s.lastSeen > 8000) {
      cleanupSession(s);
    }
  }
}, 5000);

const server = http.createServer((req, res) => {
  if (req.method !== "POST" || req.url !== "/sync") {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("MCPvP Relay Online v3 (HTTPS FastSync)");
    return;
  }

  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    let currentSession = null;

    for (let off = 0; off + PACKET_SIZE <= body.length; off += PACKET_SIZE) {
      const slice = body.subarray(off, off + PACKET_SIZE);
      const dec = cryptPacket(slice);
      if (dec.readUInt32LE(0) !== MAGIC_HEADER) continue;

      const instanceId = dec.readUInt32LE(8) || 1;
      const type = dec.readUInt8(12);
      const mode = dec.readUInt8(13);

      const s = getOrCreateSession(instanceId);
      currentSession = s;

      dec.writeUInt32LE(s.playerId >>> 0, 4);
      const reEncrypted = cryptPacket(dec);

      if (type === 10) {
        if (mode === 3) {
          s.mode = 3;
          s.opponentId = 0;
          s.outbox.push(makePacket({ senderId: s.playerId, type: 4, mode: 3, mapId: 16, slot: 0 }));
        } else if (mode === 2) {
          if (s.opponentId) continue;
          duelQueue = duelQueue.filter((id) => id !== s.playerId && [...sessions.values()].some((x) => x.playerId === id));
          if (duelQueue.length > 0) {
            const oppPid = duelQueue.shift();
            let oppSession = null;
            for (const x of sessions.values()) {
              if (x.playerId === oppPid) { oppSession = x; break; }
            }
            if (oppSession) {
              const mapId = Math.floor(Math.random() * 15) + 1;
              s.mode = 2;
              oppSession.mode = 2;
              s.opponentId = oppSession.playerId;
              oppSession.opponentId = s.playerId;
              oppSession.outbox.push(makePacket({ senderId: oppSession.playerId, type: 4, mode: 2, mapId, slot: 1 }));
              s.outbox.push(makePacket({ senderId: s.playerId, type: 4, mode: 2, mapId, slot: 0 }));
            } else {
              duelQueue.push(s.playerId);
            }
          } else {
            duelQueue.push(s.playerId);
          }
        }
      } else if (type === 7) {
        cleanupSession(s);
      } else {
        if (s.mode === 3) {
          for (const other of sessions.values()) {
            if (other.playerId !== s.playerId && other.mode === 3) {
              if (other.outbox.length < 128) other.outbox.push(reEncrypted);
            }
          }
        } else if (s.mode === 2 && s.opponentId) {
          pushToSession(s.opponentId, reEncrypted);
        }
      }
    }

    const outPayload = currentSession && currentSession.outbox.length > 0
      ? Buffer.concat(currentSession.outbox.splice(0, currentSession.outbox.length))
      : Buffer.alloc(0);

    res.writeHead(200, {
      "Content-Type": "application/octet-stream",
      "Content-Length": outPayload.length,
      "Connection": "keep-alive",
    });
    res.end(outPayload);
  });
});

server.listen(PORT, () => {
  console.log(`MCPvP FastSync Server listening on port ${PORT}`);
});
