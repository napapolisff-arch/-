import { createHash } from 'node:crypto';
import { URL } from 'node:url';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_FRAME = 8192;
const MAX_COORD = 1000;

function frame(data, opcode = 1) {
  const payload = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data));
  const header = payload.length < 126
    ? Buffer.from([0x80 | opcode, payload.length])
    : payload.length < 65536
      ? Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 255])
      : (() => { throw new Error('frame too large'); })();
  return Buffer.concat([header, payload]);
}

function send(socket, data) {
  if (!socket.destroyed && socket.writable) socket.write(frame(data));
}

function parseFrames(buffer, onText, onClose, onPing) {
  let offset = 0;
  while (buffer.length - offset >= 2) {
    const first = buffer[offset];
    const second = buffer[offset + 1];
    const opcode = first & 0x0f;
    if (!(first & 0x80) || !(second & 0x80)) throw new Error('fragmentation or unmasked client frame not supported');
    let length = second & 0x7f;
    let headerLength = 2;
    if (length === 126) {
      if (buffer.length - offset < 4) break;
      length = buffer.readUInt16BE(offset + 2); headerLength = 4;
    } else if (length === 127) throw new Error('large frames not supported');
    if (length > MAX_FRAME) throw new Error('frame too large');
    if (buffer.length - offset < headerLength + 4 + length) break;
    const mask = buffer.subarray(offset + headerLength, offset + headerLength + 4);
    const payload = Buffer.from(buffer.subarray(offset + headerLength + 4, offset + headerLength + 4 + length));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
    offset += headerLength + 4 + length;
    if (opcode === 1) onText(payload.toString('utf8'));
    else if (opcode === 8) { onClose(); break; }
    else if (opcode === 9) onPing(payload);
    else if (opcode !== 10) throw new Error('unsupported websocket opcode');
  }
  return buffer.subarray(offset);
}

export function attachRealtime({ server, jwt, db, now, clients }) {
  const roomStates = new Map();
  const connections = new Set();

  const broadcastRoom = (roomId, message, except = null) => {
    for (const client of clients) if (client.roomId === roomId && client !== except) client.send(JSON.stringify(message));
  };

  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
    if (url.pathname !== '/v1/realtime') return;
    const token = url.searchParams.get('token');
    const roomId = url.searchParams.get('roomId');
    let user;
    try {
      if (!token || !roomId) throw new Error('missing credentials');
      const payload = jwt.verify(token);
      if (!payload.sid) throw new Error('missing session');
      const session = db.prepare('SELECT id,account_id,revoked_at,expires_at FROM sessions WHERE id=? AND account_id=?').get(payload.sid, payload.sub);
      if (!session || session.revoked_at || session.expires_at <= now()) throw new Error('invalid session');
      user = db.prepare('SELECT id,nick,banned FROM accounts WHERE id=?').get(payload.sub);
      if (!user || user.banned) throw new Error('unauthorized');
      const member = db.prepare('SELECT 1 FROM room_players WHERE room_id=? AND account_id=? AND left_at IS NULL').get(roomId, user.id);
      if (!member) throw new Error('not a room member');
      const key = req.headers['sec-websocket-key'];
      if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !key) throw new Error('invalid websocket handshake');
      const accept = createHash('sha1').update(key + GUID).digest('base64');
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    } catch {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); socket.destroy(); return;
    }

    const client = { socket, roomId, userId: user.id, nick: user.nick, send: raw => { try { send(socket, raw); } catch { socket.destroy(); } } };
    clients.add(client); connections.add(client);
    if (!roomStates.has(roomId)) roomStates.set(roomId, new Map());
    const states = roomStates.get(roomId);
    const snapshot = [...states.values()];
    send(socket, { event: 'realtime.ready', roomId, userId: user.id, players: snapshot, serverTime: now() });
    broadcastRoom(roomId, { event: 'player.connected', player: { userId: user.id, nick: user.nick } }, client);

    let pending = head || Buffer.alloc(0);
    let lastInputAt = 0;
    const onText = text => {
      let message;
      try { message = JSON.parse(text); } catch { send(socket, { event: 'error', error: 'invalid_json' }); return; }
      if (!message || typeof message.type !== 'string') { send(socket, { event: 'error', error: 'invalid_message' }); return; }
      if (message.type === 'ping') { send(socket, { event: 'pong', serverTime: now() }); return; }
      if (message.type !== 'player.input') { send(socket, { event: 'error', error: 'unsupported_message' }); return; }
      const t = Date.now();
      if (t - lastInputAt < 33) return;
      lastInputAt = t;
      const p = message.position;
      if (!p || !['x','y','z'].every(k => Number.isFinite(p[k]) && Math.abs(p[k]) <= MAX_COORD)) { send(socket, { event: 'error', error: 'invalid_position' }); return; }
      const previous = states.get(user.id);
      if (previous) {
        const elapsed = Math.max(0.033, (t - previous.receivedAt) / 1000);
        const distance = Math.hypot(p.x - previous.position.x, p.y - previous.position.y, p.z - previous.position.z);
        if (distance > 35 * elapsed + 2) { send(socket, { event: 'error', error: 'movement_limit' }); return; }
      }
      const state = { userId: user.id, nick: user.nick, position: { x: p.x, y: p.y, z: p.z }, sequence: Number.isInteger(message.sequence) ? message.sequence : 0, receivedAt: t, serverTime: now() };
      states.set(user.id, state);
      const publicState = { ...state }; delete publicState.receivedAt;
      broadcastRoom(roomId, { event: 'player.state', player: publicState }, client);
      send(socket, { event: 'player.ack', sequence: state.sequence, serverTime: state.serverTime });
    };
    const onData = chunk => {
      try { pending = parseFrames(Buffer.concat([pending, chunk]), onText, () => socket.end(frame('', 8)), payload => socket.write(frame(payload, 10))); }
      catch { socket.end(frame(JSON.stringify({ event: 'error', error: 'bad_frame' }))); }
    };
    socket.on('data', onData);
    socket.on('close', cleanup);
    socket.on('end', cleanup);
    socket.on('error', cleanup);
    if (pending.length) onData(Buffer.alloc(0));
    function cleanup() {
      if (!connections.delete(client)) return;
      clients.delete(client);
      states.delete(user.id);
      if (states.size === 0) roomStates.delete(roomId);
      broadcastRoom(roomId, { event: 'player.disconnected', userId: user.id });
    }
  });
}
