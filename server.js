var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// server.js
import { DurableObject } from "cloudflare:workers";

var MAGIC_HEADER = 1296257110; // 0x4D435056 ("MCPV")
var CIPHER_KEY = 167;          // 0xA7
var PACKET_SIZE = 51;

function cryptPacket(buf) {
  const out = new Uint8Array(buf);
  let rolling = CIPHER_KEY;
  for (let i = 0; i < out.length; i++) {
    out[i] ^= rolling;
    rolling = ((rolling * 31 + 17) ^ (i & 255)) & 255;
  }
  return out;
}
__name(cryptPacket, "cryptPacket");

function makePacket(fields) {
  const buf = new Uint8Array(PACKET_SIZE);
  const view = new DataView(buf.buffer);
  view.setUint32(0, MAGIC_HEADER, true);
  view.setUint32(4, (fields.senderId || 0) >>> 0, true);
  view.setUint32(8, (fields.instanceId || 0) >>> 0, true);
  view.setUint8(12, (fields.type || 0) & 255);
  view.setUint8(13, (fields.mode || 0) & 255);
  view.setUint8(14, (fields.mapId || 1) & 255);
  view.setUint8(15, (fields.slot || 0) & 255);
  view.setFloat32(16, fields.x || 0, true);
  view.setFloat32(20, fields.y || 0, true);
  view.setFloat32(24, fields.z || 0, true);
  view.setFloat32(28, fields.yaw || 0, true);
  view.setFloat32(32, fields.pitch || 0, true);
  view.setFloat32(36, fields.hp ?? 20, true);
  view.setFloat32(40, fields.absorb || 0, true);
  view.setUint8(44, (fields.flags || 0) & 255);
  view.setUint8(45, (fields.wins || 0) & 255);
  view.setFloat32(46, fields.damageDealt || 0, true);
  view.setUint8(50, (fields.hitFlags || 0) & 255);
  return cryptPacket(buf);
}
__name(makePacket, "makePacket");

var GameRoom = class extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
  }

  getMeta(ws) {
    let meta = null;
    try {
      meta = ws.deserializeAttachment();
    } catch {}
    if (!meta) {
      meta = {
        playerId: Math.floor(Math.random() * 900000) + 100,
        instanceId: 0,
        mode: 0,
        opponentId: 0,
        searchingDuel: false
      };
      ws.serializeAttachment(meta);
    }
    return meta;
  }

  setMeta(ws, meta) {
    try {
      ws.serializeAttachment(meta);
    } catch {}
  }

  sendBin(ws, pktBuf) {
    try {
      ws.send(pktBuf);
    } catch {}
  }

  cleanupSocket(ws) {
    const meta = this.getMeta(ws);
    const sockets = this.ctx.getWebSockets();

    if (meta.mode === 3) {
      const leavePkt = makePacket({ senderId: meta.playerId, type: 7, mode: 3 });
      for (const other of sockets) {
        if (other !== ws && this.getMeta(other).mode === 3) {
          this.sendBin(other, leavePkt);
        }
      }
    } else if (meta.mode === 2 && meta.opponentId) {
      const leavePkt = makePacket({ senderId: meta.playerId, type: 7, mode: 2 });
      for (const other of sockets) {
        const om = this.getMeta(other);
        if (om.playerId === meta.opponentId) {
          this.sendBin(other, leavePkt);
          om.opponentId = 0;
          om.mode = 0;
          this.setMeta(other, om);
        }
      }
    }

    meta.mode = 0;
    meta.opponentId = 0;
    meta.searchingDuel = false;
    this.setMeta(ws, meta);
  }

  async webSocketMessage(ws, message) {
    let bytes = null;
    if (message instanceof ArrayBuffer) {
      bytes = new Uint8Array(message);
    } else if (ArrayBuffer.isView(message)) {
      bytes = new Uint8Array(message.buffer, message.byteOffset, message.byteLength);
    }
    if (!bytes) return;

    const meta = this.getMeta(ws);
    const sockets = this.ctx.getWebSockets();

    for (let off = 0; off + PACKET_SIZE <= bytes.length; off += PACKET_SIZE) {
      const slice = bytes.subarray(off, off + PACKET_SIZE);
      const dec = cryptPacket(slice);
      const view = new DataView(dec.buffer, dec.byteOffset, dec.byteLength);

      if (view.getUint32(0, true) !== MAGIC_HEADER) continue;

      const instanceId = view.getUint32(8, true) || 1;
      const type = view.getUint8(12);
      const mode = view.getUint8(13);

      // Восстановление сессии при переподключении того же окна игры
      if (!meta.instanceId && instanceId) {
        meta.instanceId = instanceId;
        for (const other of sockets) {
          if (other !== ws) {
            const om = this.getMeta(other);
            if (om.instanceId === instanceId && om.mode !== 0) {
              meta.playerId = om.playerId;
              meta.mode = om.mode;
              meta.opponentId = om.opponentId;
              break;
            }
          }
        }
        this.setMeta(ws, meta);
      }

      // Автовосстановление комнаты, если игрок уже в бою, но meta.mode сбросился
      if (meta.mode === 0 && (mode === 2 || mode === 3) && (type === 1 || type === 2 || type === 5 || type === 6)) {
        meta.mode = mode;
        if (mode === 2 && !meta.opponentId) {
          for (const other of sockets) {
            if (other !== ws) {
              const om = this.getMeta(other);
              if (om.mode === 2 && (om.opponentId === meta.playerId || !om.opponentId)) {
                meta.opponentId = om.playerId;
                om.opponentId = meta.playerId;
                this.setMeta(other, om);
                break;
              }
            }
          }
        }
        this.setMeta(ws, meta);
      }

      // Подставляем серверный playerId отправителя
      view.setUint32(4, meta.playerId >>> 0, true);
      const reEncrypted = cryptPacket(dec);

      if (type === 10) {
        // Вход в очередь поиска матча
        if (mode === 3) {
          meta.mode = 3;
          meta.opponentId = 0;
          meta.searchingDuel = false;
          this.setMeta(ws, meta);
          this.sendBin(ws, makePacket({ senderId: meta.playerId, type: 4, mode: 3, mapId: 16, slot: 0 }));
        } else if (mode === 2) {
          if (meta.mode === 2 && meta.opponentId) continue;
          meta.searchingDuel = true;
          this.setMeta(ws, meta);

          let oppWs = null;
          let oppMeta = null;
          for (const other of sockets) {
            if (other === ws) continue;
            const om = this.getMeta(other);
            if (om.searchingDuel && !om.opponentId) {
              oppWs = other;
              oppMeta = om;
              break;
            }
          }

          if (oppWs && oppMeta) {
            const mapId = Math.floor(Math.random() * 15) + 1;
            meta.mode = 2;
            meta.searchingDuel = false;
            meta.opponentId = oppMeta.playerId;

            oppMeta.mode = 2;
            oppMeta.searchingDuel = false;
            oppMeta.opponentId = meta.playerId;

            this.setMeta(ws, meta);
            this.setMeta(oppWs, oppMeta);

            this.sendBin(oppWs, makePacket({ senderId: oppMeta.playerId, type: 4, mode: 2, mapId, slot: 1 }));
            this.sendBin(ws, makePacket({ senderId: meta.playerId, type: 4, mode: 2, mapId, slot: 0 }));
          }
        }
      } else if (type === 7) {
        this.cleanupSocket(ws);
      } else if (type !== 0) {
        // Ретрансляция игровых пакетов (Sync, Hit, RoundReset, Projectile, Death, Admin)
        const targetMode = meta.mode || mode;
        if (targetMode === 3) {
          for (const other of sockets) {
            if (other !== ws && this.getMeta(other).mode === 3) {
              this.sendBin(other, reEncrypted);
            }
          }
        } else if (targetMode === 2) {
          for (const other of sockets) {
            if (other === ws) continue;
            const om = this.getMeta(other);
            if ((meta.opponentId && om.playerId === meta.opponentId) || (om.mode === 2 && om.opponentId === meta.playerId)) {
              this.sendBin(other, reEncrypted);
              break;
            }
          }
        }
      }
    }
  }

  async webSocketClose(ws) {
    this.cleanupSocket(ws);
  }

  async webSocketError(ws) {
    this.cleanupSocket(ws);
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      this.getMeta(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    return new Response("MCPvP Relay Online v10 (AutoRecover WS)", { status: 200 });
  }
};
__name(GameRoom, "GameRoom");

var server_default = {
  async fetch(request, env) {
    const id = env.GAME_ROOM.idFromName("eu-main-ws-v10");
    const stub = env.GAME_ROOM.get(id);
    return stub.fetch(request);
  }
};

export {
  GameRoom,
  server_default as default
};
