import { DurableObject } from "cloudflare:workers";

const MAGIC_HEADER = 0x4D435056;
const CIPHER_KEY = 0xA7;
const PACKET_SIZE = 51;

function cryptPacket(buf) {
  const out = new Uint8Array(buf);
  let rolling = CIPHER_KEY;
  for (let i = 0; i < out.length; i++) {
    out[i] ^= rolling;
    rolling = ((rolling * 31 + 17) ^ (i & 0xff)) & 0xff;
  }
  return out;
}

function makePacket(fields) {
  const buf = new Uint8Array(PACKET_SIZE);
  const view = new DataView(buf.buffer);
  view.setUint32(0, MAGIC_HEADER, true);
  view.setUint32(4, (fields.senderId || 0) >>> 0, true);
  view.setUint32(8, (fields.instanceId || 0) >>> 0, true);
  view.setUint8(12, (fields.type || 0) & 0xff);
  view.setUint8(13, (fields.mode || 0) & 0xff);
  view.setUint8(14, (fields.mapId || 1) & 0xff);
  view.setUint8(15, (fields.slot || 0) & 0xff);
  view.setFloat32(16, fields.x || 0, true);
  view.setFloat32(20, fields.y || 0, true);
  view.setFloat32(24, fields.z || 0, true);
  view.setFloat32(28, fields.yaw || 0, true);
  view.setFloat32(32, fields.pitch || 0, true);
  view.setFloat32(36, fields.hp ?? 20, true);
  view.setFloat32(40, fields.absorb || 0, true);
  view.setUint8(44, (fields.flags || 0) & 0xff);
  view.setUint8(45, (fields.wins || 0) & 0xff);
  view.setFloat32(46, fields.damageDealt || 0, true);
  view.setUint8(50, (fields.hitFlags || 0) & 0xff);
  return cryptPacket(buf);
}

function concatUint8Arrays(arrays) {
  let totalLength = 0;
  for (const arr of arrays) totalLength += arr.length;
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    result.set(arr, offset);
    offset += arr.length;
  }
  return result;
}

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.nextPlayerId = 100;
    this.sessions = new Map();
    this.duelQueue = [];
  }

  pruneInactive() {
    const now = Date.now();
    for (const s of this.sessions.values()) {
      if (now - s.lastSeen > 6000) {
        this.cleanupSession(s);
      }
    }
  }

  getOrCreateSession(instanceId) {
    let s = this.sessions.get(instanceId);
    if (!s) {
      s = {
        playerId: ++this.nextPlayerId,
        instanceId,
        mode: 0,
        opponentId: 0,
        outbox: [],
        lastSeen: Date.now(),
      };
      this.sessions.set(instanceId, s);
    }
    s.lastSeen = Date.now();
    return s;
  }

  pushToSession(targetId, pktBuf) {
    for (const s of this.sessions.values()) {
      if (s.playerId === targetId) {
        if (s.outbox.length < 128) s.outbox.push(pktBuf);
        break;
      }
    }
  }

  cleanupSession(s) {
    this.duelQueue = this.duelQueue.filter((id) => id !== s.playerId);
    if (s.mode === 3) {
      const leavePkt = makePacket({ senderId: s.playerId, type: 7, mode: 3 });
      for (const other of this.sessions.values()) {
        if (other.playerId !== s.playerId && other.mode === 3) {
          if (other.outbox.length < 128) other.outbox.push(leavePkt);
        }
      }
    } else if (s.mode === 2 && s.opponentId) {
      this.pushToSession(s.opponentId, makePacket({ senderId: s.playerId, type: 7, mode: 2 }));
      for (const other of this.sessions.values()) {
        if (other.playerId === s.opponentId) other.opponentId = 0;
      }
    }
    this.sessions.delete(s.instanceId);
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/sync") {
      return new Response("MCPvP Relay Online v5 (Turbo HTTP/2 Multiplex)", {
        status: 200,
        headers: { "Content-Type": "text/plain" },
      });
    }

    this.pruneInactive();

    const rawBuf = await request.arrayBuffer();
    const body = new Uint8Array(rawBuf);
    let currentSession = null;

    for (let off = 0; off + PACKET_SIZE <= body.length; off += PACKET_SIZE) {
      const slice = body.subarray(off, off + PACKET_SIZE);
      const dec = cryptPacket(slice);
      const view = new DataView(dec.buffer, dec.byteOffset, dec.byteLength);

      if (view.getUint32(0, true) !== MAGIC_HEADER) continue;

      const instanceId = view.getUint32(8, true) || 1;
      const type = view.getUint8(12);
      const mode = view.getUint8(13);

      const s = this.getOrCreateSession(instanceId);
      currentSession = s;

      view.setUint32(4, s.playerId >>> 0, true);
      const reEncrypted = cryptPacket(dec);

      if (type === 10) {
        if (mode === 3) {
          s.mode = 3;
          s.opponentId = 0;
          s.outbox.push(makePacket({ senderId: s.playerId, type: 4, mode: 3, mapId: 16, slot: 0 }));
        } else if (mode === 2) {
          if (s.opponentId) continue;
          this.duelQueue = this.duelQueue.filter(
            (id) => id !== s.playerId && [...this.sessions.values()].some((x) => x.playerId === id)
          );
          if (this.duelQueue.length > 0) {
            const oppPid = this.duelQueue.shift();
            let oppSession = null;
            for (const x of this.sessions.values()) {
              if (x.playerId === oppPid) {
                oppSession = x;
                break;
              }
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
              this.duelQueue.push(s.playerId);
            }
          } else {
            this.duelQueue.push(s.playerId);
          }
        }
      } else if (type === 7) {
        this.cleanupSession(s);
      } else if (type !== 0) {
        if (s.mode === 3) {
          for (const other of this.sessions.values()) {
            if (other.playerId !== s.playerId && other.mode === 3) {
              if (other.outbox.length < 128) other.outbox.push(reEncrypted);
            }
          }
        } else if (s.mode === 2 && s.opponentId) {
          this.pushToSession(s.opponentId, reEncrypted);
        }
      }
    }

    const outPayload =
      currentSession && currentSession.outbox.length > 0
        ? concatUint8Arrays(currentSession.outbox.splice(0, currentSession.outbox.length))
        : new Uint8Array(0);

    return new Response(outPayload, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(outPayload.length),
      },
    });
  }
}

export default {
  async fetch(request, env) {
    const id = env.GAME_ROOM.idFromName("eu-frankfurt-v5");
    const stub = env.GAME_ROOM.get(id, { locationHint: "weur" });
    return stub.fetch(request);
  },
};
