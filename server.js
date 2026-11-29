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

export class GameRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.nextPlayerId = 100;
    this.sessions = new Map();
    this.duelQueue = [];
  }

  getOrCreateSession(instanceId, ws) {
    let s = this.sessions.get(instanceId);
    if (!s) {
      s = {
        playerId: ++this.nextPlayerId,
        instanceId,
        mode: 0,
        opponentId: 0,
        ws,
      };
      this.sessions.set(instanceId, s);
    }
    if (ws) s.ws = ws;
    return s;
  }

  sendBin(s, pktBuf) {
    if (s && s.ws) {
      try {
        s.ws.send(pktBuf.buffer.slice(pktBuf.byteOffset, pktBuf.byteOffset + pktBuf.byteLength));
      } catch {}
    }
  }

  sendToId(targetId, pktBuf) {
    for (const s of this.sessions.values()) {
      if (s.playerId === targetId) {
        this.sendBin(s, pktBuf);
        break;
      }
    }
  }

  cleanupSession(s) {
    if (!s) return;
    this.duelQueue = this.duelQueue.filter((id) => id !== s.playerId);
    if (s.mode === 3) {
      const leavePkt = makePacket({ senderId: s.playerId, type: 7, mode: 3 });
      for (const other of this.sessions.values()) {
        if (other.playerId !== s.playerId && other.mode === 3) {
          this.sendBin(other, leavePkt);
        }
      }
    } else if (s.mode === 2 && s.opponentId) {
      this.sendToId(s.opponentId, makePacket({ senderId: s.playerId, type: 7, mode: 2 }));
      for (const other of this.sessions.values()) {
        if (other.playerId === s.opponentId) other.opponentId = 0;
      }
    }
    this.sessions.delete(s.instanceId);
  }

  processBytes(body, ws) {
    let bound = null;
    for (let off = 0; off + PACKET_SIZE <= body.length; off += PACKET_SIZE) {
      const slice = body.subarray(off, off + PACKET_SIZE);
      const dec = cryptPacket(slice);
      const view = new DataView(dec.buffer, dec.byteOffset, dec.byteLength);

      if (view.getUint32(0, true) !== MAGIC_HEADER) continue;

      const instanceId = view.getUint32(8, true) || 1;
      const type = view.getUint8(12);
      const mode = view.getUint8(13);

      const s = this.getOrCreateSession(instanceId, ws);
      bound = s;

      view.setUint32(4, s.playerId >>> 0, true);
      const reEncrypted = cryptPacket(dec);

      if (type === 10) {
        if (mode === 3) {
          s.mode = 3;
          s.opponentId = 0;
          this.sendBin(s, makePacket({ senderId: s.playerId, type: 4, mode: 3, mapId: 16, slot: 0 }));
        } else if (mode === 2) {
          if (s.opponentId) continue;
          this.duelQueue = this.duelQueue.filter(
            (id) => id !== s.playerId && [...this.sessions.values()].some((x) => x.playerId === id && x.ws)
          );
          if (this.duelQueue.length > 0) {
            const oppPid = this.duelQueue.shift();
            let opp = null;
            for (const x of this.sessions.values()) {
              if (x.playerId === oppPid) { opp = x; break; }
            }
            if (opp) {
              const mapId = Math.floor(Math.random() * 15) + 1;
              s.mode = 2;
              opp.mode = 2;
              s.opponentId = opp.playerId;
              opp.opponentId = s.playerId;
              this.sendBin(opp, makePacket({ senderId: opp.playerId, type: 4, mode: 2, mapId, slot: 1 }));
              this.sendBin(s, makePacket({ senderId: s.playerId, type: 4, mode: 2, mapId, slot: 0 }));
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
              this.sendBin(other, reEncrypted);
            }
          }
        } else if (s.mode === 2 && s.opponentId) {
          this.sendToId(s.opponentId, reEncrypted);
        }
      }
    }
    return bound;
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();

      let currentSession = null;
      server.addEventListener("message", (event) => {
        const d = event.data;
        let bytes = null;
        if (d instanceof ArrayBuffer) bytes = new Uint8Array(d);
        else if (ArrayBuffer.isView(d)) bytes = new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
        if (bytes) {
          const s = this.processBytes(bytes, server);
          if (s) currentSession = s;
        }
      });

      server.addEventListener("close", () => { if (currentSession) this.cleanupSession(currentSession); });
      server.addEventListener("error", () => { if (currentSession) this.cleanupSession(currentSession); });

      return new Response(null, { status: 101, webSocket: client });
    }

    return new Response("MCPvP Relay Online v6 (WS Ready)", { status: 200 });
  }
}

export default {
  async fetch(request, env) {
    const id = env.GAME_ROOM.idFromName("eu-main-ws");
    const stub = env.GAME_ROOM.get(id);
    return stub.fetch(request);
  },
};
