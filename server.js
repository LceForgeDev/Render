const http = require('http');
const WebSocket = require('ws');

const PORT = process.env.PORT || 10000;
const MAGIC_HEADER = 0x4D435056;
const NET_CIPHER_KEY = 0xA7;

function cryptPacket(buf) {
    const out = Buffer.from(buf);
    let rolling = NET_CIPHER_KEY;
    for (let i = 0; i < out.length; i++) {
        out[i] ^= rolling;
        rolling = ((rolling * 31 + 17) ^ (i & 0xFF)) & 0xFF;
    }
    return out;
}

const server = http.createServer((req, res) => {
    res.writeHead(200);
    res.end('MCPvP Relay Online');
});

const wss = new WebSocket.Server({ server });

let nextPlayerId = 100;
const duelQueue = [];       // [{ ws, id, instanceId }]
const duelRooms = new Map(); // ws -> opponentWs
const ffaPlayers = new Set(); // Set of ws

function removePlayer(ws) {
    // Удаляем из очереди
    for (let i = duelQueue.length - 1; i >= 0; i--) {
        if (duelQueue[i].ws === ws) duelQueue.splice(i, 1);
    }
    // Уведомляем соперника в дуэли
    if (duelRooms.has(ws)) {
        const opp = duelRooms.get(ws);
        duelRooms.delete(ws);
        duelRooms.delete(opp);
        if (opp && opp.readyState === WebSocket.OPEN) {
            const leave = Buffer.alloc(60);
            leave.writeUInt32LE(MAGIC_HEADER, 0);
            leave.writeUInt32LE(ws.playerId || 0, 4);
            leave.writeUInt8(7, 12); // type = 7 (Leave)
            opp.send(cryptPacket(leave));
        }
    }
    // Удаляем из FFA
    if (ffaPlayers.has(ws)) {
        ffaPlayers.delete(ws);
        const leave = Buffer.alloc(60);
        leave.writeUInt32LE(MAGIC_HEADER, 0);
        leave.writeUInt32LE(ws.playerId || 0, 4);
        leave.writeUInt8(7, 12);
        const enc = cryptPacket(leave);
        for (const p of ffaPlayers) {
            if (p.readyState === WebSocket.OPEN) p.send(enc);
        }
    }
}

wss.on('connection', (ws) => {
    ws.playerId = nextPlayerId++;

    ws.on('message', (data) => {
        const buf = Buffer.from(data);
        if (buf.length < 16) return;

        const pkt = cryptPacket(buf);
        const magic = pkt.readUInt32LE(0);
        if (magic !== MAGIC_HEADER) return;

        const instanceId = pkt.readUInt32LE(8);
        const type = pkt.readUInt8(12);
        const mode = pkt.readUInt8(13);

        pkt.writeUInt32LE(ws.playerId, 4); // Проставляем реальный senderId

        // Поиск матча (type == 10)
        if (type === 10) {
            if (mode === 2) { // DUEL
                removePlayer(ws);
                const oppIdx = duelQueue.findIndex(q => q.instanceId !== instanceId && q.ws.readyState === WebSocket.OPEN);
                if (oppIdx !== -1) {
                    const opp = duelQueue.splice(oppIdx, 1)[0];
                    duelRooms.set(ws, opp.ws);
                    duelRooms.set(opp.ws, ws);

                    const mapId = Math.floor(Math.random() * 15) + 1;

                    const startHost = Buffer.from(pkt);
                    startHost.writeUInt32LE(opp.id, 4);
                    startHost.writeUInt8(4, 12); // type = 4 (Start)
                    startHost.writeUInt8(2, 13);
                    startHost.writeUInt8(mapId, 14);
                    startHost.writeUInt8(1, 15); // Host role

                    const startClient = Buffer.from(pkt);
                    startClient.writeUInt32LE(ws.playerId, 4);
                    startClient.writeUInt8(4, 12);
                    startClient.writeUInt8(2, 13);
                    startClient.writeUInt8(mapId, 14);
                    startClient.writeUInt8(0, 15); // Client role

                    opp.ws.send(cryptPacket(startHost));
                    ws.send(cryptPacket(startClient));
                } else {
                    if (!duelQueue.some(q => q.ws === ws)) {
                        duelQueue.push({ ws, id: ws.playerId, instanceId });
                    }
                    const ack = Buffer.from(pkt);
                    ack.writeUInt8(11, 12);
                    ws.send(cryptPacket(ack));
                }
            } else if (mode === 3) { // FFA
                removePlayer(ws);
                ffaPlayers.add(ws);
                const startFfa = Buffer.from(pkt);
                startFfa.writeUInt8(4, 12);
                startFfa.writeUInt8(3, 13);
                startFfa.writeUInt8(16, 14);
                startFfa.writeUInt8(1, 15);
                ws.send(cryptPacket(startFfa));
            }
            return;
        }

        if (type === 7) {
            removePlayer(ws);
            return;
        }

        const outEnc = cryptPacket(pkt);
        if (duelRooms.has(ws)) {
            const opp = duelRooms.get(ws);
            if (opp && opp.readyState === WebSocket.OPEN) opp.send(outEnc);
        } else if (ffaPlayers.has(ws)) {
            for (const p of ffaPlayers) {
                if (p !== ws && p.readyState === WebSocket.OPEN) p.send(outEnc);
            }
        }
    });

    ws.on('close', () => removePlayer(ws));
    ws.on('error', () => removePlayer(ws));
});

server.listen(PORT, () => console.log(`MCPvP Server listening on ${PORT}`));
