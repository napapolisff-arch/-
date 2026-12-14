import 'dotenv/config';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import jwt from '@fastify/jwt';
import { createHmac, randomUUID, randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, basename } from 'node:path';
import { db, now } from './db.js';
import { account, createAccount as createUser, requireActive, updateCleanNick } from './auth.js';
import { nickSchema, createAccount as accountSchema, tournament, regions, room } from './validation.js';
import { attachRealtime } from './realtime.js';
import { selectCompatibleTickets } from './matchmaking.js';

const app = Fastify({ logger: true, bodyLimit: 1024 * 1024 });
const jwtSecret = process.env.JWT_SECRET;
if (process.env.NODE_ENV === 'production' && (!jwtSecret || jwtSecret.length < 32 || jwtSecret === 'dev-only-change-me')) {
  throw new Error('JWT_SECRET precisa estar definido com pelo menos 32 caracteres em produção');
}
await app.register(cors, { origin: process.env.CORS_ORIGIN ? process.env.CORS_ORIGIN.split(',').map(x => x.trim()) : true });
await app.register(jwt, { secret: jwtSecret || 'dev-only-change-me' });
const clients = new Set();
const hashSecret = value => createHash('sha256').update(String(value)).digest('hex');
const accessTtl = process.env.ACCESS_TOKEN_TTL || '15m';
const refreshDays = Math.max(1, Math.min(90, Number(process.env.REFRESH_TOKEN_DAYS || 30)));
const contentRoot = process.env.ADDRESSABLES_CONTENT_ROOT || './content/aa';
const contentCatalogPath = join(contentRoot, 'catalog.json');
const contentAndroidRoot = join(contentRoot, 'Android');
let hostedCatalog;
let hostedBundles = [];
try {
  hostedCatalog = JSON.parse(readFileSync(contentCatalogPath, 'utf8'));
    const publicBase = (process.env.BACKEND_PUBLIC_URL || 'https://stumble-fish-backend-0-56.onrender.com').replace(/\/$/, '');
  hostedCatalog.m_InternalIds = hostedCatalog.m_InternalIds.map(id => {
    const prefix = '{UnityEngine.AddressableAssets.Addressables.RuntimePath}/Android/';
    return id.startsWith(prefix) ? `${publicBase}/user/assets/Android/${basename(id)}` : id;
  });
  hostedCatalog.m_BuildResultHash = process.env.ADDRESSABLES_CATALOG_HASH || hostedCatalog.m_BuildResultHash;
} catch { hostedCatalog = null; }
try {
  hostedBundles = readdirSync(contentAndroidRoot).filter(file => /^[A-Za-z0-9_.-]+\.bundle$/.test(file)).map(file => {
    const data = readFileSync(join(contentAndroidRoot, file));
    return { name: file, path: `/user/assets/Android/${file}`, size: statSync(join(contentAndroidRoot, file)).size, sha256: createHash('sha256').update(data).digest('hex') };
  });
} catch { hostedBundles = []; }
function issueSession(a, req = {}) {
  const id = randomUUID();
  const refreshToken = randomBytes(48).toString('base64url');
  const refreshExpires = new Date(Date.now() + refreshDays * 86400000).toISOString();
  const accessToken = app.jwt.sign({ sub: a.id, sid: id }, { expiresIn: accessTtl });
  db.prepare(`INSERT INTO sessions(id,account_id,access_token_hash,refresh_token_hash,device_id,platform,expires_at,revoked_at,created_at)
    VALUES(?,?,?,?,?,?,?,NULL,?)`).run(id, a.id, hashSecret(accessToken), hashSecret(refreshToken),
      String(req.headers?.['x-device-id'] || req.body?.deviceId || '').slice(0,128) || null,
      Number.isInteger(req.body?.platform) ? req.body.platform : null, refreshExpires, now());
  return { account:a, userId:a.id, accessToken, token:accessToken, refreshToken, sessionId:id, expiresIn:accessTtl };
}
const auth = async (req, reply) => {
  try {
    await req.jwtVerify();
    if (!req.user?.sid) throw Object.assign(new Error('sessão inválida; faça login novamente'), { statusCode:401 });
    const session = db.prepare('SELECT id,account_id,revoked_at,expires_at FROM sessions WHERE id=? AND account_id=?').get(req.user.sid, req.user.sub);
    if (!session || session.revoked_at || session.expires_at <= now()) throw Object.assign(new Error('sessão expirada ou revogada'), { statusCode:401 });
    const claims = req.user;
    req.user = { ...account(claims.sub), sid:claims.sid };
    requireActive(req.user);
  } catch (e) { return reply.code(e.statusCode || 401).send({ error: e.message }); }
};
const admin = async (req, reply) => { await auth(req, reply); if (reply.sent) return; const allowed = new Set(String(process.env.ADMIN_ACCOUNT_IDS || '').split(',').map(x => x.trim()).filter(Boolean)); if (!allowed.has(req.user.id)) return reply.code(403).send({ error: 'acesso administrativo necessário' }); };
const json = (s, fallback) => { try { return JSON.parse(s); } catch { return fallback; } };
const props = { MAP: 'map', MAP_ID: 'map_id', GAME_ID: 'game_id', ROOM_ID: 'room_id', PARTYSTART: 'party_start', PARTY_MERGE: 'party_merge', LOAD: 'load', LOAD_READY: 'load_ready', START: 'start', ROUND: 'round', ROUND_END: 'round_end', ROUNDS_NUMBER: 'rounds_number', PLAY_WITH_BOTS: 'play_with_bots', PLAYER_NUMBER: 'player_number', EVENT_ID: 'event_id', TOURNAMENT_LOBBY_NAME: 'tournaments', TOURNAMENTX_MAX_PLAYERS: 'tournamentx_max_players', TOURNAMENTX_MIN_PLAYERS: 'tournamentx_min_players', TOURNAMENTX_ENTRY_TOKEN: 'tournamentx_entry_token', TX_ID: 'tx_id', EMOTE_BLOCK_STATUS: 'emote_block_status', TICKET: 'ticket', PLUGIN_VERSION: 'plugin_version', MAX_TIME_PLAYER_SEARCH: 'max_time_player_search', PARTY_TYPE: 'party_type', TYPE_GAME: 'type_game', NEXT_ROOM: 'next_room', MASTER: 'master' };
app.get('/', async () => ({ ok: true, service: 'stumble-backend', health: '/health' }));
app.get('/health', async () => ({ ok: true, service: 'stumble-backend', protocol: { ownHttpMatchmaking: true, roomMembership: true, roomEvents: 'polling', realtimeWebSocket: true, inventoryShop: true, friendRequests: true, pusherAuthEndpoints: true, photonQuantumWire: false }, time: now() }));
app.get('/v1/protocol', async () => ({ transport: 'own-http-json', matchmaking: { createTicket: 'POST /v1/matchmaking/tickets', ticketStatus: 'GET /v1/matchmaking/tickets/:id', cancelTicket: 'DELETE /v1/matchmaking/tickets/:id' }, rooms: { get: 'GET /v1/rooms/:id', join: 'POST /v1/rooms/:id/join', leave: 'POST /v1/rooms/:id/leave', events: 'GET /v1/rooms/:id/events' }, social: { friends: 'GET /v1/friends', requests: 'GET /v1/friends/requests', sendRequest: 'POST /v1/friends/:id', acceptRequest: 'POST /v1/friends/requests/:id/accept' }, economy: { catalog: 'GET /v1/shop/items', inventory: 'GET /v1/inventory', purchase: 'POST /v1/shop/purchase', ledger: 'GET /v1/gems/ledger' }, realtime: { transport: 'websocket', path: '/v1/realtime?roomId=:roomId&token=:jwt', messages: ['ping','player.input'], serverEvents: ['realtime.ready','player.connected','player.disconnected','player.state','player.ack'] }, photonQuantum: { implemented: false, note: 'Requires separately licensed/authorized Photon/Quantum infrastructure and protocol integration.' }, pusher: { authorize: '/pusher/authorize', authenticate: '/pusher/authenticate', privateUserPrefix: 'private-user-' }, roomConstants: props, plugins: { Normal: 0, CustomParty: 1, NormalParty: 2, GameEventsParty: 3, UGC: 4, GameEvents: 5, TournamentsX: 6, ClassicTournaments: 7 } }));
app.get('/user/assets/catalog.json', async (req, rep) => {
  if (!hostedCatalog) return rep.code(404).send({ error: 'catálogo Addressables não instalado' });
  return hostedCatalog;
});
app.get('/user/assets/catalog.hash', async (req, rep) => {
  if (!hostedCatalog) return rep.code(404).send({ error: 'catálogo Addressables não instalado' });
  rep.type('text/plain').send(`${hostedCatalog.m_BuildResultHash || ''}\n`);
});
app.get('/user/assets/Android/:file', async (req, rep) => {
  const file = String(req.params.file || '');
  if (!/^[A-Za-z0-9_.-]+\.bundle$/.test(file)) return rep.code(400).send({ error: 'arquivo Addressables inválido' });
  try {
    const data = await readFile(join(contentAndroidRoot, file));
    rep.type('application/octet-stream').header('Cache-Control', 'public, max-age=31536000, immutable').send(data);
  } catch { return rep.code(404).send({ error: 'bundle Addressables não encontrado' }); }
});
async function userConfig() {
  const baseUrl = process.env.BACKEND_PUBLIC_URL || 'https://stumble-fish-backend-0-56.onrender.com';
  const catalogUrl = `${baseUrl}/user/assets/catalog.json`;
  const remoteLoadPath = `${baseUrl}/user/assets/Android/`;
  return { ok: true, maintenance: false, forceUpdate: false, downloadRequired: true, version: process.env.BACKEND_VERSION || '0.56.0', backendUrl: baseUrl, apiUrl: baseUrl, apiBaseUrl: baseUrl, auth: { login: '/user/login', refresh: '/v1/auth/refresh', local: true }, assets: { enabled: true, downloadEnabled: true, downloadRequired: true, catalogInApk: false, manifestUrl: `${baseUrl}/user/assets/manifest`, catalogUrl, contentCatalogUrl: catalogUrl, remoteLoadPath, baseUrl }, addressables: { enabled: true, catalogInApk: false, catalogUpdateEnabled: true, catalogUrl, contentCatalogUrl: catalogUrl, remoteLoadPath, buildTarget: 'Android' }, resources: { enabled: true, catalogInApk: false, downloadRequired: true, catalogUrl, remoteLoadPath }, realtime: { enabled: true, path: '/v1/realtime' } };
}
// Legacy APK builds request GET /user instead of /user/config during bootstrap.
app.get('/user', userConfig);
app.get('/user/config', userConfig);
app.get('/user/assets/manifest', async () => ({ version: process.env.ASSETS_VERSION || hostedCatalog?.m_BuildResultHash || '1', files: hostedBundles, bundles: hostedBundles, addressables: hostedBundles, downloadRequired: true, note: 'O cliente deve consultar o catálogo e baixar as dependências necessárias.' }));
	app.post('/v1/accounts', async (req, rep) => { if (process.env.NODE_ENV === 'production' && process.env.ENABLE_LOCAL_AUTH !== 'true') return rep.code(403).send({error:'criação de conta local desativada em produção'}); try { const x = accountSchema.parse(req.body); const a = createUser(x.nick, x.region); const providerUserId=String(req.body?.providerUserId||randomUUID()); db.prepare('INSERT INTO auth_identities(provider,provider_user_id,account_id,metadata_json,created_at) VALUES(?,?,?,?,?)').run('local',providerUserId,a.id,'{}',now()); return rep.code(201).send({...issueSession(a, req),providerUserId}); } catch (e) { return rep.code(400).send({ error: e.issues?.[0]?.message || e.message }); } });
app.get('/v1/auth/providers', async () => ({
  providers: ['local'],
  localEnabled: process.env.NODE_ENV !== 'production' || process.env.ENABLE_LOCAL_AUTH === 'true'
}));
async function localLogin(req, rep, compatibility = false) { try {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const provider = compatibility ? 'local' : String(body.provider || 'local').toLowerCase();
  if (provider !== 'local') return rep.code(400).send({ error:'somente o provedor local está habilitado' });
  if (process.env.NODE_ENV === 'production' && process.env.ENABLE_LOCAL_AUTH !== 'true') return rep.code(403).send({ error:'login local desativado em produção' });
  // O APK atual usa /user/login e pode enviar nomes diferentes dos do SDK JS.
  let providerUserId = String(body.providerUserId || body.externalId || body.userId || body.stumbleId || body.guestId || body.deviceId || req.headers?.['x-device-id'] || '');
  if (!providerUserId && compatibility) {
    // Alguns clientes antigos enviam um corpo diferente e não têm providerUserId.
    // O hash evita criar uma conta nova a cada tentativa sem registrar o payload.
    providerUserId = `legacy-${hashSecret(JSON.stringify(body)).slice(0, 96)}`;
  }
  if (!providerUserId || providerUserId.length > 128) return rep.code(400).send({ error:'identificador local ausente ou inválido' });
  const identity = db.prepare('SELECT account_id FROM auth_identities WHERE provider=? AND provider_user_id=?').get(provider, providerUserId);
  let a = identity ? account(identity.account_id) : null;
  if (!a) {
    const nick = String(body.nick || body.username || body.displayName || body.playerName || `player${Math.floor(Math.random() * 100000)}`).slice(0, 12);
    const safeNick = /^[A-Za-z0-9_]{4,12}$/.test(nick) ? nick : `player${Math.floor(Math.random() * 10000)}`;
    a = createUser(safeNick, regions.includes(body.region) ? body.region : 'south_america');
    db.prepare('INSERT INTO auth_identities(provider,provider_user_id,account_id,metadata_json,created_at) VALUES(?,?,?,?,?)').run(provider, providerUserId, a.id, JSON.stringify({}), now());
  }
  requireActive(a);
  const session = issueSession(a, req);
  req.log?.info({ accountId: a.id, providerUserId, nick: a.nick, compatibility }, 'local player login');
  if (!compatibility) return session;
  // Aliases preservam compatibilidade com clientes antigos que não conhecem o SDK /v1.
  const config = await userConfig();
  return { ...session, ...config, user: session.account, user_id: session.userId, expires_in: session.expiresIn, access_token: session.accessToken, refresh_token: session.refreshToken, assets: { ...config.assets, adEnabled: true }, resources: { ...config.resources, adEnabled: true } };
} catch (e) { return rep.code(e.statusCode || 400).send({ error: e.issues?.[0]?.message || e.message }); } }
app.post('/v1/auth/login', async (req, rep) => localLogin(req, rep, false));
app.get('/user/login', async () => ({ ok: true, method: 'POST', endpoint: '/user/login', version: process.env.BACKEND_VERSION || '0.56.0', message: 'Envie o identificador do dispositivo no corpo JSON para iniciar a sessão.' }));
app.post('/user/login', async (req, rep) => localLogin(req, rep, true));
app.post('/v1/auth/refresh', async (req, rep) => {
  const refreshToken = String(req.body?.refreshToken || '');
  if (refreshToken.length < 40) return rep.code(401).send({ error:'refresh token inválido' });
  const session = db.prepare('SELECT * FROM sessions WHERE refresh_token_hash=? AND revoked_at IS NULL').get(hashSecret(refreshToken));
  if (!session || session.expires_at <= now()) return rep.code(401).send({ error:'sessão expirada ou revogada' });
  const a = account(session.account_id);
  try { requireActive(a); } catch (e) { return rep.code(e.statusCode || 403).send({ error:e.message }); }
  const nextRefresh = randomBytes(48).toString('base64url');
  const accessToken = app.jwt.sign({ sub:a.id, sid:session.id }, { expiresIn:accessTtl });
  const updated = db.prepare(`UPDATE sessions SET access_token_hash=?,refresh_token_hash=?,expires_at=? WHERE id=? AND revoked_at IS NULL AND refresh_token_hash=?`)
    .run(hashSecret(accessToken), hashSecret(nextRefresh), new Date(Date.now()+refreshDays*86400000).toISOString(), session.id, hashSecret(refreshToken));
  if (!updated.changes) return rep.code(401).send({ error:'refresh token já utilizado; autentique novamente' });
  return { account:a, userId:a.id, accessToken, token:accessToken, refreshToken:nextRefresh, sessionId:session.id, expiresIn:accessTtl };
});
app.post('/v1/auth/logout', { preHandler: auth }, async req => {
  db.prepare('UPDATE sessions SET revoked_at=? WHERE id=? AND account_id=? AND revoked_at IS NULL').run(now(), req.user.sid, req.user.id);
  return { ok:true };
});
app.get('/v1/auth/sessions', { preHandler: auth }, async req => db.prepare(`SELECT id,device_id AS deviceId,platform,created_at AS createdAt,expires_at AS expiresAt
  FROM sessions WHERE account_id=? AND revoked_at IS NULL AND expires_at>? ORDER BY created_at DESC`).all(req.user.id, now()));
app.delete('/v1/auth/sessions/:id', { preHandler: auth }, async (req, rep) => {
  const result = db.prepare('UPDATE sessions SET revoked_at=? WHERE id=? AND account_id=? AND revoked_at IS NULL').run(now(), req.params.id, req.user.id);
  return result.changes ? { ok:true } : rep.code(404).send({ error:'sessão não encontrada' });
});
app.get('/v1/accounts/me', { preHandler: auth }, async req => ({ account: account(req.user.id) }));
app.get('/v1/accounts/:id', async (req, rep) => { const a = account(req.params.id); return a ? { id: a.id, nick: a.nick, display_nick: a.display_nick, region: a.region } : rep.code(404).send({ error: 'conta não encontrada' }); });
app.patch('/v1/me/nick', { preHandler: auth }, async (req, rep) => { try { const nick = nickSchema.parse(req.body?.nick); return { account: updateCleanNick(req.user.id, nick) }; } catch (e) { return rep.code(400).send({ error: e.issues?.[0]?.message || e.message }); } });
app.patch('/v1/me/region', { preHandler: auth }, async (req, rep) => { if (!regions.includes(req.body?.region)) return rep.code(400).send({ error: 'região inválida' }); db.prepare('UPDATE accounts SET region=? WHERE id=?').run(req.body.region, req.user.id); return { account: account(req.user.id) }; });
app.get('/v1/regions', async () => regions.map(id => ({ id, pingMs: { south_america: 35, north_america: 110, europe: 170, asia: 260 }[id] })));
app.get('/v1/friends', { preHandler: auth }, async req => db.prepare("SELECT a.id,a.nick,a.display_nick,a.region FROM friends f JOIN accounts a ON a.id=f.friend_id WHERE f.account_id=? AND f.status='accepted'").all(req.user.id));
app.get('/v1/friends/requests', { preHandler: auth }, async req => ({ incoming: db.prepare("SELECT r.id,r.from_id AS fromId,a.nick,a.display_nick,r.created_at AS createdAt FROM friend_requests r JOIN accounts a ON a.id=r.from_id WHERE r.to_id=? AND r.status='pending' ORDER BY r.id DESC").all(req.user.id), outgoing: db.prepare("SELECT r.id,r.to_id AS toId,a.nick,a.display_nick,r.created_at AS createdAt FROM friend_requests r JOIN accounts a ON a.id=r.to_id WHERE r.from_id=? AND r.status='pending' ORDER BY r.id DESC").all(req.user.id) }));
app.post('/v1/friends/:id', { preHandler: auth }, async (req, rep) => {
  const targetId = req.params.id;
  if (targetId === req.user.id) return rep.code(400).send({ error: 'não é possível adicionar a própria conta' });
  if (!account(targetId)) return rep.code(404).send({ error: 'amigo não encontrado' });
  if (db.prepare("SELECT 1 FROM friends WHERE account_id=? AND friend_id=? AND status='accepted'").get(req.user.id,targetId)) return { ok:true, status:'accepted' };
  const reverse = db.prepare("SELECT id FROM friend_requests WHERE from_id=? AND to_id=? AND status='pending'").get(targetId,req.user.id);
  if (reverse) {
    db.transaction(() => {
      db.prepare("UPDATE friend_requests SET status='accepted',updated_at=? WHERE id=?").run(now(),reverse.id);
      db.prepare("INSERT OR REPLACE INTO friends(account_id,friend_id,status) VALUES(?,?, 'accepted')").run(req.user.id,targetId);
      db.prepare("INSERT OR REPLACE INTO friends(account_id,friend_id,status) VALUES(?,?, 'accepted')").run(targetId,req.user.id);
    })();
    return { ok:true, status:'accepted' };
  }
  const created = now();
  const result = db.prepare("INSERT INTO friend_requests(from_id,to_id,status,created_at,updated_at) VALUES(?,?,'pending',?,?) ON CONFLICT(from_id,to_id) DO UPDATE SET status='pending',updated_at=excluded.updated_at").run(req.user.id,targetId,created,created);
  db.prepare('INSERT INTO notifications(account_id,type,payload_json,created_at) VALUES(?,?,?,?)').run(targetId,'friend_request',JSON.stringify({ fromId:req.user.id, nick:req.user.nick }),created);
  return rep.code(201).send({ ok:true, status:'pending', requestId:Number(result.lastInsertRowid) || null });
});
app.post('/v1/friends/requests/:id/accept', { preHandler: auth }, async (req, rep) => {
  const request = db.prepare("SELECT * FROM friend_requests WHERE id=? AND to_id=? AND status='pending'").get(Number(req.params.id),req.user.id);
  if (!request) return rep.code(404).send({ error:'solicitação não encontrada' });
  db.transaction(() => {
    db.prepare("UPDATE friend_requests SET status='accepted',updated_at=? WHERE id=?").run(now(),request.id);
    db.prepare("INSERT OR REPLACE INTO friends(account_id,friend_id,status) VALUES(?,?, 'accepted')").run(req.user.id,request.from_id);
    db.prepare("INSERT OR REPLACE INTO friends(account_id,friend_id,status) VALUES(?,?, 'accepted')").run(request.from_id,req.user.id);
  })();
  return { ok:true, status:'accepted' };
});
app.delete('/v1/friends/requests/:id', { preHandler: auth }, async (req, rep) => {
  const result = db.prepare("UPDATE friend_requests SET status='declined',updated_at=? WHERE id=? AND (to_id=? OR from_id=?) AND status='pending'").run(now(),Number(req.params.id),req.user.id,req.user.id);
  return result.changes ? { ok:true } : rep.code(404).send({ error:'solicitação não encontrada' });
});
app.delete('/v1/friends/:id', { preHandler: auth }, async (req, rep) => { const result = db.prepare('DELETE FROM friends WHERE account_id=? AND friend_id=?').run(req.user.id, req.params.id); db.prepare('DELETE FROM friends WHERE account_id=? AND friend_id=?').run(req.params.id, req.user.id); return result.changes ? { ok: true } : rep.code(404).send({ error: 'amizade não encontrada' }); });
app.get('/v1/notifications', { preHandler: auth }, async req => db.prepare('SELECT id,type,payload_json AS payload,read_at AS readAt,created_at AS createdAt FROM notifications WHERE account_id=? ORDER BY id DESC LIMIT 100').all(req.user.id).map(x => ({ ...x, payload: json(x.payload, {}) })));
app.post('/v1/notifications/:id/read', { preHandler: auth }, async (req, rep) => { const result = db.prepare('UPDATE notifications SET read_at=? WHERE id=? AND account_id=? AND read_at IS NULL').run(now(), Number(req.params.id), req.user.id); return result.changes ? { ok: true, read: true } : rep.code(404).send({ error: 'notificação não encontrada ou já lida' }); });
app.post('/v1/reports', { preHandler: auth }, async (req, rep) => { const body = req.body || {}; const reportedId = String(body.reportedId || ''); const reason = Number(body.reason); if (!reportedId || reportedId === req.user.id || !account(reportedId) || !Number.isInteger(reason) || reason < 0 || reason > 20) return rep.code(400).send({ error: 'denúncia inválida' }); const result = db.prepare('INSERT INTO reports(reporter_id,reported_id,reason,game_session_id,tournament_match_id,tournament_id,created_at) VALUES(?,?,?,?,?,?,?)').run(req.user.id, reportedId, reason, body.gameSessionId || null, body.matchId || null, body.tournamentId || null, now()); return rep.code(201).send({ ok: true, reportId: result.lastInsertRowid, status: 'open' }); });
app.get('/v1/gems/ledger', { preHandler: auth }, async req => db.prepare('SELECT amount,balance_after AS balanceAfter,reason,reference_id AS referenceId,created_at AS createdAt FROM gems_ledger WHERE account_id=? ORDER BY id DESC LIMIT 100').all(req.user.id));
app.get('/v1/shop/items', async req => db.prepare('SELECT id,name,description,item_type AS itemType,price_gems AS priceGems,metadata_json AS metadata FROM shop_items WHERE active=1 ORDER BY item_type,name').all().map(x => ({ ...x, metadata:json(x.metadata,{}) })));
app.get('/v1/inventory', { preHandler: auth }, async req => db.prepare("SELECT i.item_id AS itemId,i.quantity,i.acquired_at AS acquiredAt,s.name,s.description,s.item_type AS itemType,s.metadata_json AS metadata FROM inventory i JOIN shop_items s ON s.id=i.item_id WHERE i.account_id=? AND i.quantity>0 ORDER BY s.item_type,s.name").all(req.user.id).map(x => ({ ...x, metadata:json(x.metadata,{}) })));
app.post('/v1/shop/purchase', { preHandler: auth }, async (req, rep) => {
  const itemId = String(req.body?.itemId || '');
  const quantity = Number(req.body?.quantity ?? 1);
  const key = String(req.body?.idempotencyKey || '');
  if (!itemId || !Number.isInteger(quantity) || quantity < 1 || quantity > 100 || !/^[A-Za-z0-9._:-]{8,100}$/.test(key)) return rep.code(400).send({ error:'itemId, quantidade ou idempotencyKey inválido' });
  const prior = db.prepare('SELECT * FROM shop_purchases WHERE account_id=? AND idempotency_key=?').get(req.user.id,key);
  if (prior) { if (prior.item_id !== itemId || prior.quantity !== quantity) return rep.code(409).send({ error:'idempotencyKey já utilizada em outra compra' }); return { ok:true, purchaseId:prior.id, replayed:true, gemsSpent:prior.total_gems, account:account(req.user.id) }; }
  const item = db.prepare('SELECT * FROM shop_items WHERE id=? AND active=1').get(itemId);
  if (!item) return rep.code(404).send({ error:'item não encontrado ou indisponível' });
  const total = item.price_gems * quantity;
  if (!Number.isSafeInteger(total) || total < 0) return rep.code(400).send({ error:'preço inválido' });
  try {
    const purchaseId = randomUUID();
    db.transaction(() => {
      const current = account(req.user.id);
      if (current.gems < total) throw new Error('gemas insuficientes');
      db.prepare('UPDATE accounts SET gems=gems-? WHERE id=?').run(total,req.user.id);
      const balance = account(req.user.id).gems;
      db.prepare('INSERT INTO inventory(account_id,item_id,quantity,acquired_at) VALUES(?,?,?,?) ON CONFLICT(account_id,item_id) DO UPDATE SET quantity=quantity+excluded.quantity').run(req.user.id,itemId,quantity,now());
      db.prepare('INSERT INTO gems_ledger(account_id,amount,balance_after,reason,reference_id,actor_id,created_at) VALUES(?,?,?,?,?,?,?)').run(req.user.id,-total,balance,'shop_purchase',purchaseId,req.user.id,now());
      db.prepare('INSERT INTO shop_purchases(id,account_id,item_id,quantity,total_gems,idempotency_key,created_at) VALUES(?,?,?,?,?,?,?)').run(purchaseId,req.user.id,itemId,quantity,total,key,now());
    })();
    return rep.code(201).send({ ok:true,purchaseId,itemId,quantity,gemsSpent:total,account:account(req.user.id) });
  } catch (e) { return rep.code(e.message==='gemas insuficientes'?402:409).send({ error:e.message }); }
});
// Party social flow: party owner, members, friend-only invitations and capacity checks.
app.post('/v1/parties', { preHandler: auth }, async (req, rep) => {
  const maxPlayers = Number(req.body?.maxPlayers ?? 4);
  if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 8) return rep.code(400).send({ error:'maxPlayers deve estar entre 2 e 8' });
  const partyType = String(req.body?.partyType || 'normal').slice(0,32);
  const properties = req.body?.properties && typeof req.body.properties === 'object' && !Array.isArray(req.body.properties) ? req.body.properties : {};
  const id = randomUUID(), stamp = now();
  db.transaction(() => {
    db.prepare('INSERT INTO parties(id,owner_id,status,max_players,party_type,properties_json,created_at,updated_at) VALUES(?,?,\'open\',?,?,?,?,?)')
      .run(id,req.user.id,maxPlayers,partyType,JSON.stringify(properties),stamp,stamp);
    db.prepare("INSERT INTO party_members(party_id,account_id,role,joined_at) VALUES(?,?,'owner',?)").run(id,req.user.id,stamp);
  })();
  return rep.code(201).send({ partyId:id, ownerId:req.user.id, maxPlayers, partyType, status:'open', members:[{ accountId:req.user.id, nick:req.user.nick, role:'owner' }] });
});
app.get('/v1/parties/me', { preHandler: auth }, async req => {
  const membership = db.prepare('SELECT p.* FROM party_members m JOIN parties p ON p.id=m.party_id WHERE m.account_id=? AND p.status=\'open\' ORDER BY p.created_at DESC LIMIT 1').get(req.user.id);
  if (!membership) return { party:null };
  const members = db.prepare('SELECT a.id AS accountId,a.nick,a.display_nick AS displayNick,m.role,m.joined_at AS joinedAt FROM party_members m JOIN accounts a ON a.id=m.account_id WHERE m.party_id=? ORDER BY m.joined_at').all(membership.id);
  return { party:{ partyId:membership.id, ownerId:membership.owner_id, status:membership.status, maxPlayers:membership.max_players, partyType:membership.party_type, properties:json(membership.properties_json,{}), members } };
});
app.get('/v1/parties/:id', { preHandler: auth }, async (req, rep) => {
  const p = db.prepare('SELECT * FROM parties WHERE id=? AND status=\'open\'').get(req.params.id);
  if (!p) return rep.code(404).send({ error:'party não encontrada' });
  if (!db.prepare('SELECT 1 FROM party_members WHERE party_id=? AND account_id=?').get(p.id,req.user.id)) return rep.code(403).send({ error:'somente membros podem consultar esta party' });
  const members = db.prepare('SELECT a.id AS accountId,a.nick,a.display_nick AS displayNick,m.role,m.joined_at AS joinedAt FROM party_members m JOIN accounts a ON a.id=m.account_id WHERE m.party_id=? ORDER BY m.joined_at').all(p.id);
  return { partyId:p.id, ownerId:p.owner_id, status:p.status, maxPlayers:p.max_players, partyType:p.party_type, properties:json(p.properties_json,{}), members };
});
app.post('/v1/parties/:id/invites', { preHandler: auth }, async (req, rep) => {
  const p = db.prepare("SELECT * FROM parties WHERE id=? AND status='open'").get(req.params.id);
  if (!p) return rep.code(404).send({ error:'party não encontrada' });
  if (!db.prepare('SELECT 1 FROM party_members WHERE party_id=? AND account_id=?').get(p.id,req.user.id)) return rep.code(403).send({ error:'somente membros podem convidar' });
  const targetId = String(req.body?.accountId || '');
  if (!targetId || targetId===req.user.id || !account(targetId)) return rep.code(400).send({ error:'conta convidada inválida' });
  if (!db.prepare("SELECT 1 FROM friends WHERE account_id=? AND friend_id=? AND status='accepted'").get(req.user.id,targetId)) return rep.code(403).send({ error:'convites de party são permitidos apenas para amigos' });
  if (db.prepare('SELECT 1 FROM party_members WHERE party_id=? AND account_id=?').get(p.id,targetId)) return { ok:true, alreadyMember:true };
  const count = db.prepare('SELECT COUNT(*) AS n FROM party_members WHERE party_id=?').get(p.id).n;
  if (count >= p.max_players) return rep.code(409).send({ error:'party cheia' });
  const stamp=now();
  const invite = db.prepare("INSERT INTO party_invites(party_id,from_id,to_id,status,created_at,updated_at) VALUES(?,?,?,'pending',?,?) ON CONFLICT(party_id,to_id) DO UPDATE SET from_id=excluded.from_id,status='pending',updated_at=excluded.updated_at").run(p.id,req.user.id,targetId,stamp,stamp);
  db.prepare('INSERT INTO notifications(account_id,type,payload_json,created_at) VALUES(?,?,?,?)').run(targetId,'party_invite',JSON.stringify({partyId:p.id,fromId:req.user.id,nick:req.user.nick}),stamp);
  return rep.code(201).send({ ok:true, inviteId:Number(invite.lastInsertRowid)||null });
});
app.get('/v1/parties/invites', { preHandler: auth }, async req => db.prepare("SELECT i.id AS inviteId,i.party_id AS partyId,i.from_id AS fromId,a.nick AS fromNick,i.created_at AS createdAt FROM party_invites i JOIN accounts a ON a.id=i.from_id WHERE i.to_id=? AND i.status='pending' ORDER BY i.id DESC").all(req.user.id));
app.delete('/v1/parties/invites/:id', { preHandler: auth }, async (req,rep) => {
  const result=db.prepare("UPDATE party_invites SET status='declined',updated_at=? WHERE id=? AND to_id=? AND status='pending'").run(now(),Number(req.params.id),req.user.id);
  return result.changes?{ok:true}:rep.code(404).send({error:'convite não encontrado'});
});
app.post('/v1/parties/:id/accept', { preHandler: auth }, async (req, rep) => {
  const p = db.prepare("SELECT * FROM parties WHERE id=? AND status='open'").get(req.params.id);
  if (!p) return rep.code(404).send({ error:'party não encontrada' });
  const invite = db.prepare("SELECT * FROM party_invites WHERE party_id=? AND to_id=? AND status='pending'").get(p.id,req.user.id);
  if (!invite) return rep.code(404).send({ error:'convite não encontrado' });
  const current = db.prepare("SELECT 1 FROM party_members m JOIN parties p ON p.id=m.party_id WHERE m.account_id=? AND p.status='open'").get(req.user.id);
  if (current) return rep.code(409).send({ error:'saia da party atual antes de aceitar outro convite' });
  const count = db.prepare('SELECT COUNT(*) AS n FROM party_members WHERE party_id=?').get(p.id).n;
  if (count >= p.max_players) return rep.code(409).send({ error:'party cheia' });
  db.transaction(() => {
    db.prepare("INSERT INTO party_members(party_id,account_id,role,joined_at) VALUES(?,?,'member',?)").run(p.id,req.user.id,now());
    db.prepare("UPDATE party_invites SET status='accepted',updated_at=? WHERE id=?").run(now(),invite.id);
  })();
  return { ok:true, partyId:p.id };
});
app.post('/v1/parties/:id/leave', { preHandler: auth }, async (req, rep) => {
  const p = db.prepare("SELECT * FROM parties WHERE id=? AND status='open'").get(req.params.id);
  if (!p) return rep.code(404).send({ error:'party não encontrada' });
  const member = db.prepare('SELECT role FROM party_members WHERE party_id=? AND account_id=?').get(p.id,req.user.id);
  if (!member) return rep.code(404).send({ error:'membro não encontrado' });
  db.transaction(() => {
    db.prepare('DELETE FROM party_members WHERE party_id=? AND account_id=?').run(p.id,req.user.id);
    if (member.role==='owner') {
      const next = db.prepare('SELECT account_id FROM party_members WHERE party_id=? ORDER BY joined_at LIMIT 1').get(p.id);
      if (next) db.prepare("UPDATE party_members SET role='owner' WHERE party_id=? AND account_id=?").run(p.id,next.account_id);
      db.prepare('UPDATE parties SET owner_id=?,status=?,updated_at=? WHERE id=?').run(next?.account_id || p.owner_id,next ? 'open':'closed',now(),p.id);
    }
  })();
  return { ok:true };
});
app.delete('/v1/parties/:id', { preHandler: auth }, async (req, rep) => {
  const p = db.prepare('SELECT * FROM parties WHERE id=?').get(req.params.id);
  if (!p) return rep.code(404).send({ error:'party não encontrada' });
  if (p.owner_id!==req.user.id) return rep.code(403).send({ error:'somente o dono pode encerrar a party' });
  db.transaction(() => {
    db.prepare("UPDATE parties SET status='closed',updated_at=? WHERE id=?").run(now(),p.id);
    db.prepare("UPDATE party_invites SET status='cancelled',updated_at=? WHERE party_id=? AND status='pending'").run(now(),p.id);
    db.prepare('DELETE FROM party_members WHERE party_id=?').run(p.id);
  })();
  return { ok:true };
});

app.get('/v1/tournaments', async req => { const rows = db.prepare(`SELECT t.*,COUNT(p.account_id) player_count FROM tournaments t LEFT JOIN tournament_players p ON p.tournament_id=t.id WHERE (? IS NULL OR t.type=?) GROUP BY t.id ORDER BY t.starts_at`).all(req.query?.type || null, req.query?.type || null); return rows.map(tournamentView); });
function tournamentView(t) { return { Id: Number(t.id) || t.id, id: t.id, Type: t.type, Status: t.status, Time: t.starts_at, TournamentName: t.tournament_name || t.title, title: t.title, Description: t.description, AdditionalDescription: t.additional_description, EntryFee: { Items: [{ Id: 1, Type: 1, Amount: t.entry_gems, PotAmount: t.entry_gems }] }, PhaseCount: t.phase_count, RoundCount: t.round_count, Season: t.season, SeasonPart: t.season_part, IsInvitationOnly: !!t.is_invitation_only, Prizes: json(t.prize_json, {}), Rounds: json(t.rounds_json, []), AllowedEmotes: json(t.allowed_emotes_json, []), playerCount: t.player_count, CustomProperties: json(t.custom_properties_json, {}) }; }
app.get('/v1/tournaments/:id', async (req, rep) => { const t = db.prepare('SELECT * FROM tournaments WHERE id=?').get(req.params.id); return t ? tournamentView(t) : rep.code(404).send({ error: 'torneio não encontrado' }); });
app.post('/v1/tournaments', { preHandler: auth }, async (req, rep) => { try { const x = tournament.parse(req.body); const id = String(Date.now()) + Math.floor(Math.random() * 1000); db.prepare(`INSERT INTO tournaments(id,type,title,tournament_name,description,additional_description,banner_url,entry_gems,max_players,team_size,starts_at,duration_days,prize_json,rounds_json,allowed_emotes_json,created_by,status,created_at,season,season_part,phase_count,round_count,private_code,is_invitation_only,custom_properties_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,x.type,x.title,x.tournamentName||x.title,x.description||null,x.additionalDescription||null,x.bannerUrl||null,x.entryGems,x.maxPlayers,x.teamSize,x.startsAt,x.durationDays||null,JSON.stringify(x.prizes),JSON.stringify(x.rounds),JSON.stringify(x.allowedEmotes),req.user.id,'open',now(),x.season,x.seasonPart,1,x.rounds.length,x.privateCode||null,x.privateCode?1:0,JSON.stringify(x.customProperties)); broadcast({ event: 'tournament.created', id }); return rep.code(201).send(tournamentView(db.prepare('SELECT * FROM tournaments WHERE id=?').get(id))); } catch (e) { return rep.code(400).send({ error: e.issues?.[0]?.message || e.message }); } });

app.post('/v1/tournaments/:id/invites', { preHandler: auth }, async (req,rep) => {
  const t=db.prepare('SELECT * FROM tournaments WHERE id=?').get(req.params.id);
  if (!t) return rep.code(404).send({error:'torneio não encontrado'});
  const admins=new Set(String(process.env.ADMIN_ACCOUNT_IDS||'').split(',').map(x=>x.trim()).filter(Boolean));
  if (t.created_by!==req.user.id&&!admins.has(req.user.id)) return rep.code(403).send({error:'somente organizador ou administrador pode convidar'});
  const targetId=String(req.body?.accountId||'');
  if (!targetId||targetId===req.user.id||!account(targetId)) return rep.code(400).send({error:'conta convidada inválida'});
  const stamp=now();
  const result=db.prepare(`INSERT INTO tournament_invites(tournament_id,account_id,status) VALUES(?,?,0)
    ON CONFLICT(tournament_id,account_id) DO UPDATE SET status=0,accepted_at=NULL,declined_at=NULL`).run(t.id,targetId);
  db.prepare('INSERT INTO notifications(account_id,type,payload_json,created_at) VALUES(?,?,?,?)')
    .run(targetId,'tournament_invite',JSON.stringify({tournamentId:t.id,title:t.title,fromId:req.user.id}),stamp);
  return rep.code(201).send({ok:true,inviteId:Number(result.lastInsertRowid)||null});
});
app.get('/v1/tournament-invites', { preHandler: auth }, async req =>
  db.prepare(`SELECT i.id AS inviteId,i.tournament_id AS tournamentId,t.title,t.starts_at AS startsAt,i.status
    FROM tournament_invites i JOIN tournaments t ON t.id=i.tournament_id WHERE i.account_id=? AND i.status=0 ORDER BY i.id DESC`).all(req.user.id));
app.post('/v1/tournament-invites/:id/accept', { preHandler: auth }, async (req,rep) => {
  const invite=db.prepare('SELECT * FROM tournament_invites WHERE id=? AND account_id=? AND status=0').get(Number(req.params.id),req.user.id);
  if (!invite) return rep.code(404).send({error:'convite não encontrado'});
  const t=db.prepare('SELECT * FROM tournaments WHERE id=?').get(invite.tournament_id);
  if (!t||t.status!=='open'||Date.parse(t.starts_at)<=Date.now()) return rep.code(409).send({error:'inscrições encerradas'});
  try {
    db.transaction(()=>{
      if (db.prepare('SELECT 1 FROM tournament_players WHERE tournament_id=? AND account_id=?').get(t.id,req.user.id)) throw new Error('já inscrito');
      if (db.prepare('SELECT COUNT(*) n FROM tournament_players WHERE tournament_id=?').get(t.id).n>=t.max_players) throw new Error('torneio lotado');
      if (req.user.gems<t.entry_gems) throw new Error('gemas insuficientes');
      db.prepare('UPDATE accounts SET gems=gems-? WHERE id=?').run(t.entry_gems,req.user.id);
      const balance=account(req.user.id).gems;
      db.prepare('INSERT INTO gems_ledger(account_id,amount,balance_after,reason,reference_id,actor_id,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(req.user.id,-t.entry_gems,balance,'tournament_entry',t.id,req.user.id,now());
      db.prepare('INSERT INTO tournament_players(tournament_id,account_id,joined_at) VALUES(?,?,?)').run(t.id,req.user.id,now());
      db.prepare('UPDATE tournament_invites SET status=1,accepted_at=? WHERE id=?').run(now(),invite.id);
    })();
    return {ok:true,tournamentId:t.id};
  } catch(e) { return rep.code(e.message==='gemas insuficientes'?402:409).send({error:e.message}); }
});
app.delete('/v1/tournament-invites/:id', { preHandler: auth }, async (req,rep) => {
  const result=db.prepare('UPDATE tournament_invites SET status=2,declined_at=? WHERE id=? AND account_id=? AND status=0').run(now(),Number(req.params.id),req.user.id);
  return result.changes?{ok:true}:rep.code(404).send({error:'convite não encontrado'});
});
app.post('/v1/tournaments/:id/party', { preHandler: auth }, async (req,rep) => {
  const t=db.prepare('SELECT * FROM tournaments WHERE id=?').get(req.params.id);
  if (!t) return rep.code(404).send({error:'torneio não encontrado'});
  const enrolled=db.prepare('SELECT 1 FROM tournament_players WHERE tournament_id=? AND account_id=?').get(t.id,req.user.id);
  if (!enrolled) return rep.code(403).send({error:'inscrição no torneio necessária para criar equipe'});
  const id=randomUUID(), code=randomBytes(5).toString('hex').toUpperCase(), stamp=now();
  db.transaction(()=>{
    db.prepare("INSERT INTO tournament_parties(id,tournament_id,owner_id,code,status,created_at) VALUES(?,?,?,?,'open',?)").run(id,t.id,req.user.id,code,stamp);
    db.prepare("INSERT INTO tournament_party_members(party_id,account_id,team_id,status,joined_at) VALUES(?,?,0,'joined',?)").run(id,req.user.id,stamp);
  })();
  return rep.code(201).send({partyId:id,code,tournamentId:t.id,ownerId:req.user.id});
});
app.post('/v1/tournament-parties/:id/invites', { preHandler: auth }, async (req,rep) => {
  const party=db.prepare("SELECT * FROM tournament_parties WHERE id=? AND status='open'").get(req.params.id);
  if (!party) return rep.code(404).send({error:'equipe não encontrada'});
  if (party.owner_id!==req.user.id) return rep.code(403).send({error:'somente o líder pode convidar'});
  const targetId=String(req.body?.accountId||'');
  if (!account(targetId)||targetId===req.user.id) return rep.code(400).send({error:'conta inválida'});
  if (!db.prepare("SELECT 1 FROM friends WHERE account_id=? AND friend_id=? AND status='accepted'").get(req.user.id,targetId)) return rep.code(403).send({error:'convide apenas amigos'});
  const stamp=now();
  const result=db.prepare(`INSERT INTO tournament_party_invites(party_id,from_id,to_id,status,created_at,updated_at) VALUES(?,?,?,'pending',?,?)
    ON CONFLICT(party_id,to_id) DO UPDATE SET from_id=excluded.from_id,status='pending',updated_at=excluded.updated_at`).run(party.id,req.user.id,targetId,stamp,stamp);
  db.prepare('INSERT INTO notifications(account_id,type,payload_json,created_at) VALUES(?,?,?,?)')
    .run(targetId,'tournament_party_invite',JSON.stringify({partyId:party.id,tournamentId:party.tournament_id,fromId:req.user.id}),stamp);
  return rep.code(201).send({ok:true,inviteId:Number(result.lastInsertRowid)||null});
});
app.get('/v1/tournament-party-invites', { preHandler: auth }, async req =>
  db.prepare(`SELECT i.id AS inviteId,i.party_id AS partyId,p.tournament_id AS tournamentId,i.from_id AS fromId,a.nick AS fromNick,i.created_at AS createdAt
    FROM tournament_party_invites i JOIN tournament_parties p ON p.id=i.party_id JOIN accounts a ON a.id=i.from_id
    WHERE i.to_id=? AND i.status='pending' ORDER BY i.id DESC`).all(req.user.id));
app.delete('/v1/tournament-party-invites/:id', { preHandler: auth }, async (req,rep) => {
  const result=db.prepare("UPDATE tournament_party_invites SET status='declined',updated_at=? WHERE id=? AND to_id=? AND status='pending'").run(now(),Number(req.params.id),req.user.id);
  return result.changes?{ok:true}:rep.code(404).send({error:'convite não encontrado'});
});
app.post('/v1/tournament-party-invites/:id/accept', { preHandler: auth }, async (req,rep) => {
  const invite=db.prepare("SELECT * FROM tournament_party_invites WHERE id=? AND to_id=? AND status='pending'").get(Number(req.params.id),req.user.id);
  if (!invite) return rep.code(404).send({error:'convite não encontrado'});
  const party=db.prepare("SELECT * FROM tournament_parties WHERE id=? AND status='open'").get(invite.party_id);
  if (!party) return rep.code(404).send({error:'equipe encerrada'});
  const tournament=db.prepare('SELECT team_size FROM tournaments WHERE id=?').get(party.tournament_id);
  const count=db.prepare("SELECT COUNT(*) n FROM tournament_party_members WHERE party_id=? AND status='joined'").get(party.id).n;
  if (count>=Math.max(1,tournament?.team_size||4)) return rep.code(409).send({error:'equipe cheia'});
  if (db.prepare("SELECT 1 FROM tournament_party_members WHERE party_id=? AND account_id=?").get(party.id,req.user.id)) return {ok:true,partyId:party.id};
  db.transaction(()=>{
    db.prepare("INSERT INTO tournament_party_members(party_id,account_id,team_id,status,joined_at) VALUES(?,?,0,'joined',?)").run(party.id,req.user.id,now());
    db.prepare("UPDATE tournament_party_invites SET status='accepted',updated_at=? WHERE id=?").run(now(),invite.id);
  })();
  return {ok:true,partyId:party.id};
});
app.post('/v1/tournament-parties/join', { preHandler: auth }, async (req,rep) => {
  const code=String(req.body?.code||'').toUpperCase();
  const party=db.prepare("SELECT * FROM tournament_parties WHERE code=? AND status='open'").get(code);
  if (!party) return rep.code(404).send({error:'código de equipe inválido'});
  const tournament=db.prepare('SELECT team_size FROM tournaments WHERE id=?').get(party.tournament_id);
  const count=db.prepare("SELECT COUNT(*) n FROM tournament_party_members WHERE party_id=? AND status='joined'").get(party.id).n;
  if (count>=Math.max(1,tournament?.team_size||4)) return rep.code(409).send({error:'equipe cheia'});
  db.prepare("INSERT OR IGNORE INTO tournament_party_members(party_id,account_id,team_id,status,joined_at) VALUES(?,?,0,'joined',?)").run(party.id,req.user.id,now());
  return {ok:true,partyId:party.id,tournamentId:party.tournament_id};
});
app.delete('/v1/tournament-parties/:id/members/:accountId', { preHandler: auth }, async (req,rep) => {
  const party=db.prepare('SELECT * FROM tournament_parties WHERE id=?').get(req.params.id);
  if (!party) return rep.code(404).send({error:'equipe não encontrada'});
  if (party.owner_id!==req.user.id) return rep.code(403).send({error:'somente o líder pode remover membros'});
  if (req.params.accountId===party.owner_id) return rep.code(400).send({error:'o líder não pode remover a si mesmo'});
  const result=db.prepare('DELETE FROM tournament_party_members WHERE party_id=? AND account_id=?').run(party.id,req.params.accountId);
  return result.changes?{ok:true}:rep.code(404).send({error:'membro não encontrado'});
});

app.post('/v1/tournaments/:id/join', { preHandler: auth }, async (req, rep) => { const t = db.prepare('SELECT * FROM tournaments WHERE id=?').get(req.params.id); if (!t) return rep.code(404).send({ error: 'torneio não encontrado' }); try { const tx = db.transaction(() => { if (db.prepare('SELECT 1 FROM tournament_players WHERE tournament_id=? AND account_id=?').get(t.id, req.user.id)) throw new Error('player já inscrito'); if (db.prepare('SELECT COUNT(*) n FROM tournament_players WHERE tournament_id=?').get(t.id).n >= t.max_players) throw new Error('torneio lotado'); if (t.status !== 'open' || Date.parse(t.starts_at) <= Date.now()) throw new Error('inscrições encerradas'); if (t.is_invitation_only && String(req.body?.privateCode || '') !== String(t.private_code || '')) throw new Error('código de convite inválido'); if (req.user.gems < t.entry_gems) throw new Error('gemas insuficientes'); db.prepare('UPDATE accounts SET gems=gems-? WHERE id=?').run(t.entry_gems, req.user.id); const balance = account(req.user.id).gems; db.prepare('INSERT INTO gems_ledger(account_id,amount,balance_after,reason,reference_id,actor_id,created_at) VALUES(?,?,?,?,?,?,?)').run(req.user.id, -t.entry_gems, balance, 'tournament_entry', t.id, req.user.id, now()); db.prepare('INSERT INTO tournament_players(tournament_id,account_id,joined_at) VALUES(?,?,?)').run(t.id, req.user.id, now()); }); tx(); broadcast({ event: 'tournament.player_joined', id: t.id, accountId: req.user.id }); return { ok: true, tournamentId: t.id }; } catch (e) { return rep.code(e.message === 'gemas insuficientes' ? 402 : e.message === 'inscrições encerradas' || e.message === 'código de convite inválido' ? 403 : 409).send({ error: e.message }); } });
app.post('/v1/tournaments/:id/checkin', { preHandler: auth }, async (req, rep) => { const r = db.prepare('UPDATE tournament_players SET checked_in=1 WHERE tournament_id=? AND account_id=?').run(req.params.id, req.user.id); return r.changes ? { ok: true, checkedIn: true } : rep.code(404).send({ error: 'inscrição não encontrada' }); });
app.get('/v1/tournaments/:id/matches', { preHandler: auth }, async (req, rep) => { const t = db.prepare('SELECT * FROM tournaments WHERE id=?').get(req.params.id); if (!t) return rep.code(404).send({ error: 'torneio não encontrado' }); const isCreator = t.created_by === req.user.id; const isPlayer = !!db.prepare('SELECT 1 FROM tournament_players WHERE tournament_id=? AND account_id=?').get(t.id, req.user.id); if (!isCreator && !isPlayer) return rep.code(403).send({ error: 'inscrição necessária para consultar partidas' }); return db.prepare('SELECT * FROM tournament_matches WHERE tournament_id=?').all(req.params.id).map(matchView); });
app.post('/v1/tournaments/:id/matches', { preHandler: auth }, async (req, rep) => { const tournamentRow = db.prepare('SELECT * FROM tournaments WHERE id=?').get(req.params.id); if (!tournamentRow) return rep.code(404).send({ error: 'torneio não encontrado' }); const admins = new Set(String(process.env.ADMIN_ACCOUNT_IDS || '').split(',').map(x => x.trim()).filter(Boolean)); if (tournamentRow.created_by !== req.user.id && !admins.has(req.user.id)) return rep.code(403).send({ error: 'somente o criador do torneio ou administrador pode criar partidas' }); const m = req.body || {}; if (!Array.isArray(m.users) || m.users.length > 100 || !m.users.every(x => typeof x === 'string' && x.length <= 100)) return rep.code(400).send({ error: 'lista de jogadores inválida' }); const id = String(Date.now()) + Math.floor(Math.random() * 1000); const secret = randomUUID(); db.prepare('INSERT INTO tournament_matches(id,tournament_id,match_id,phase_id,group_id,round_id,secret,deadline,status,game_count,users_json,properties_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,req.params.id,Number(m.matchId||1),Number(m.phaseId||1),Number(m.groupId||0),Number(m.roundId||1),secret,m.deadline||null,0,Number(m.gameCount||1),JSON.stringify(m.users||[]),JSON.stringify(m.properties||{})); return rep.code(201).send(matchView(db.prepare('SELECT * FROM tournament_matches WHERE id=?').get(id))); });
function matchView(m) { return { Id: Number(m.id) || m.id, MatchId: m.match_id, PhaseId: m.phase_id, GroupId: m.group_id, RoundId: m.round_id, Secret: m.secret, Deadline: m.deadline, Status: m.status, PlayedGameCount: m.played_game_count, GameCount: m.game_count, Users: json(m.users_json, []), Properties: json(m.properties_json, {}) }; }
app.post('/v1/matches/:id/ready', { preHandler: auth }, async (req, rep) => { const m = db.prepare('SELECT * FROM tournament_matches WHERE id=?').get(req.params.id); if (!m) return rep.code(404).send({ error: 'match não encontrada' }); const enrolled = db.prepare('SELECT 1 FROM tournament_players WHERE account_id=? AND tournament_id=?').get(req.user.id, m.tournament_id); const listed = json(m.users_json, []).includes(req.user.id); if (!enrolled && !listed) return rep.code(403).send({ error: 'jogador não participa desta partida' }); db.prepare('UPDATE tournament_players SET checked_in=1 WHERE account_id=? AND tournament_id=?').run(req.user.id, m.tournament_id); broadcast({ event: 'match.user_ready', matchId: m.id, userId: req.user.id }); return { ok: true, USER_READY_KEY: true }; });
app.post('/v1/matches/:id/results', { preHandler: auth }, async (req, rep) => { const m = db.prepare('SELECT * FROM tournament_matches WHERE id=?').get(req.params.id); if (!m) return rep.code(404).send({ error: 'match não encontrada' }); const tournamentRow = db.prepare('SELECT created_by FROM tournaments WHERE id=?').get(m.tournament_id); const admins = new Set(String(process.env.ADMIN_ACCOUNT_IDS || '').split(',').map(x => x.trim()).filter(Boolean)); if (tournamentRow?.created_by !== req.user.id && !admins.has(req.user.id)) return rep.code(403).send({ error: 'somente o organizador ou administrador pode enviar resultados oficiais' }); if (m.status === 5) return rep.code(409).send({ error: 'resultado desta partida já foi enviado' }); if (req.body && JSON.stringify(req.body).length > 65536) return rep.code(400).send({ error: 'resultado muito grande' }); db.prepare('UPDATE tournament_matches SET status=5,played_game_count=played_game_count+1 WHERE id=?').run(m.id); db.prepare('INSERT INTO game_sessions(id,match_id,room_id,started_at,finished_at,results_json) VALUES(?,?,?,?,?,?)').run(randomUUID(),m.id,req.body?.roomId||null,req.body?.startedAt||now(),now(),JSON.stringify(req.body||{})); broadcast({ event: 'match.finished', matchId: m.id }); return { ok: true, status: 5 }; });

// Game-session and replay APIs, based on the capabilities named in the APK contract manifest.
// These are this backend's own JSON endpoints, not a reproduction of Photon/Quantum wire traffic.
function canAccessMatch(match, userId) {
  const tournament = db.prepare('SELECT created_by FROM tournaments WHERE id=?').get(match.tournament_id);
  const admins = new Set(String(process.env.ADMIN_ACCOUNT_IDS || '').split(',').map(x=>x.trim()).filter(Boolean));
  return tournament?.created_by===userId || admins.has(userId) ||
    json(match.users_json,[]).includes(userId) ||
    !!db.prepare('SELECT 1 FROM tournament_players WHERE tournament_id=? AND account_id=?').get(match.tournament_id,userId);
}
app.post('/v1/game-sessions', { preHandler: auth }, async (req, rep) => {
  const matchId=String(req.body?.matchId||'');
  const match=db.prepare('SELECT * FROM tournament_matches WHERE id=?').get(matchId);
  if (!match) return rep.code(404).send({error:'match não encontrada'});
  if (!canAccessMatch(match,req.user.id)) return rep.code(403).send({error:'jogador não participa desta partida'});
  if (match.status===5) return rep.code(409).send({error:'partida já finalizada'});
  const id=randomUUID(), startedAt=now(), roomId=req.body?.roomId ? String(req.body.roomId).slice(0,100) : null;
  const participantIds=[...new Set([...json(match.users_json,[]),req.user.id])].slice(0,100);
  db.transaction(()=>{
    db.prepare('INSERT INTO game_sessions(id,match_id,room_id,started_at,results_json) VALUES(?,?,?,?,?)').run(id,match.id,roomId,startedAt,'{}');
    for (const accountId of participantIds) {
      if (account(accountId)) db.prepare('INSERT OR IGNORE INTO game_session_players(session_id,account_id,season) VALUES(?,?,?)').run(id,accountId,new Date().getUTCFullYear());
    }
  })();
  return rep.code(201).send({gameSessionId:id,matchId:match.id,roomId,startedAt,status:'active'});
});
app.post('/v1/game-sessions/:id/results', { preHandler: auth }, async (req, rep) => {
  const session=db.prepare('SELECT * FROM game_sessions WHERE id=?').get(req.params.id);
  if (!session) return rep.code(404).send({error:'game session não encontrada'});
  const match=db.prepare('SELECT * FROM tournament_matches WHERE id=?').get(session.match_id);
  if (!match || !canAccessMatch(match,req.user.id)) return rep.code(403).send({error:'sem permissão para registrar resultado'});
  const tournament=db.prepare('SELECT created_by FROM tournaments WHERE id=?').get(match.tournament_id);
  const admins=new Set(String(process.env.ADMIN_ACCOUNT_IDS||'').split(',').map(x=>x.trim()).filter(Boolean));
  if (tournament?.created_by!==req.user.id && !admins.has(req.user.id)) return rep.code(403).send({error:'somente organizador ou administrador registra resultado oficial'});
  if (session.finished_at) return rep.code(409).send({error:'resultado já registrado'});
  const players=req.body?.players;
  if (!Array.isArray(players)||players.length>100||!players.every(p=>p&&typeof p.accountId==='string'&&Number.isInteger(Number(p.rank))&&Number(p.rank)>0&&Number.isFinite(Number(p.score))&&Math.abs(Number(p.score))<=100000000)) return rep.code(400).send({error:'lista de resultados inválida'});
  const eligible=new Set([...json(match.users_json,[]),...db.prepare('SELECT account_id FROM tournament_players WHERE tournament_id=?').all(match.tournament_id).map(x=>x.account_id)]);
  if (players.some(p=>!eligible.has(p.accountId))) return rep.code(400).send({error:'resultado contém jogador não inscrito na partida'});
  const clean=players.map(p=>({accountId:p.accountId,rank:Number(p.rank),score:Number(p.score),outcome:p.outcome&&typeof p.outcome==='object'?p.outcome:{}}));
  const stamp=now(), season=Number.isInteger(Number(req.body?.season))?Number(req.body.season):new Date().getUTCFullYear();
  db.transaction(()=>{
    db.prepare('UPDATE game_sessions SET finished_at=?,results_json=? WHERE id=? AND finished_at IS NULL').run(stamp,JSON.stringify({players:clean,submittedBy:req.user.id,season}),session.id);
    for (const p of clean) db.prepare(`INSERT INTO game_session_players(session_id,account_id,rank,score,outcome_json,season)
      VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,account_id) DO UPDATE SET rank=excluded.rank,score=excluded.score,outcome_json=excluded.outcome_json,season=excluded.season`)
      .run(session.id,p.accountId,p.rank,p.score,JSON.stringify(p.outcome),season);
    db.prepare('UPDATE tournament_matches SET status=5,played_game_count=played_game_count+1 WHERE id=?').run(match.id);
  })();
  broadcast({event:'game_session.finished',gameSessionId:session.id,matchId:match.id});
  return {ok:true,gameSessionId:session.id,finishedAt:stamp,players:clean.length};
});
app.get('/v1/matches/:id/game-sessions', { preHandler: auth }, async (req,rep) => {
  const match=db.prepare('SELECT * FROM tournament_matches WHERE id=?').get(req.params.id);
  if (!match) return rep.code(404).send({error:'match não encontrada'});
  if (!canAccessMatch(match,req.user.id)) return rep.code(403).send({error:'sem permissão'});
  return db.prepare('SELECT id AS gameSessionId,room_id AS roomId,started_at AS startedAt,finished_at AS finishedAt FROM game_sessions WHERE match_id=? ORDER BY started_at').all(match.id);
});
function canAccessGameSession(session,userId) {
  const match=db.prepare('SELECT * FROM tournament_matches WHERE id=?').get(session.match_id);
  if (!match) return false;
  const tournament=db.prepare('SELECT created_by FROM tournaments WHERE id=?').get(match.tournament_id);
  const admins=new Set(String(process.env.ADMIN_ACCOUNT_IDS||'').split(',').map(x=>x.trim()).filter(Boolean));
  if (tournament?.created_by===userId||admins.has(userId)) return true;
  return !!db.prepare('SELECT 1 FROM game_session_players WHERE session_id=? AND account_id=?').get(session.id,userId);
}
app.post('/v1/game-sessions/:id/replay', { preHandler: auth }, async (req,rep) => {
  const session=db.prepare('SELECT * FROM game_sessions WHERE id=?').get(req.params.id);
  if (!session) return rep.code(404).send({error:'game session não encontrada'});
  if (!canAccessGameSession(session,req.user.id)) return rep.code(403).send({error:'sem permissão'});
  const encoded=String(req.body?.dataBase64||'');
  if (!encoded||encoded.length>7_000_000||!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) return rep.code(400).send({error:'replay inválido ou maior que 5 MB'});
  const data=Buffer.from(encoded,'base64');
  if (!data.length||data.length>5*1024*1024) return rep.code(400).send({error:'replay inválido ou maior que 5 MB'});
  const metadata=req.body?.metadata&&typeof req.body.metadata==='object'&&!Array.isArray(req.body.metadata)?req.body.metadata:{};
  db.prepare(`INSERT INTO replay_files(session_id,metadata_json,data,submitted_at,created_at) VALUES(?,?,?,?,?)
    ON CONFLICT(session_id) DO UPDATE SET metadata_json=excluded.metadata_json,data=excluded.data,submitted_at=excluded.submitted_at`)
    .run(session.id,JSON.stringify({...metadata,submittedBy:req.user.id,bytes:data.length}),data,now(),now());
  return {ok:true,gameSessionId:session.id,bytes:data.length};
});
app.get('/v1/game-sessions/:id/replay/metadata', { preHandler: auth }, async (req,rep) => {
  const session=db.prepare('SELECT * FROM game_sessions WHERE id=?').get(req.params.id);
  if (!session) return rep.code(404).send({error:'game session não encontrada'});
  if (!canAccessGameSession(session,req.user.id)) return rep.code(403).send({error:'sem permissão'});
  const replay=db.prepare('SELECT metadata_json,submitted_at FROM replay_files WHERE session_id=?').get(session.id);
  return replay?{gameSessionId:session.id,metadata:json(replay.metadata_json,{}),submittedAt:replay.submitted_at}:rep.code(404).send({error:'replay não encontrado'});
});
app.get('/v1/game-sessions/:id/replay/data', { preHandler: auth }, async (req,rep) => {
  const session=db.prepare('SELECT * FROM game_sessions WHERE id=?').get(req.params.id);
  if (!session) return rep.code(404).send({error:'game session não encontrada'});
  if (!canAccessGameSession(session,req.user.id)) return rep.code(403).send({error:'sem permissão'});
  const replay=db.prepare('SELECT data FROM replay_files WHERE session_id=?').get(session.id);
  return replay?{gameSessionId:session.id,dataBase64:Buffer.from(replay.data).toString('base64')}:rep.code(404).send({error:'replay não encontrado'});
});
app.get('/v1/stats/season-profile', { preHandler: auth }, async req => {
  const season=Number.isInteger(Number(req.query?.season))?Number(req.query.season):new Date().getUTCFullYear();
  const stats=db.prepare(`SELECT COUNT(*) AS games,COALESCE(SUM(score),0) AS totalScore,
    COALESCE(SUM(CASE WHEN rank=1 THEN 1 ELSE 0 END),0) AS wins,
    MIN(rank) AS bestRank FROM game_session_players WHERE account_id=? AND season=?`).get(req.user.id,season);
  return {accountId:req.user.id,season,games:stats.games,totalScore:stats.totalScore,wins:stats.wins,bestRank:stats.bestRank};
});
app.get('/v1/tournaments/:id/score', { preHandler: auth }, async (req,rep) => {
  const tournament=db.prepare('SELECT * FROM tournaments WHERE id=?').get(req.params.id);
  if (!tournament) return rep.code(404).send({error:'torneio não encontrado'});
  const participant=!!db.prepare('SELECT 1 FROM tournament_players WHERE tournament_id=? AND account_id=?').get(tournament.id,req.user.id);
  if (tournament.created_by!==req.user.id&&!participant) return rep.code(403).send({error:'inscrição necessária'});
  return db.prepare(`SELECT p.account_id AS accountId,a.nick,COUNT(*) AS games,COALESCE(SUM(p.score),0) AS score,
    SUM(CASE WHEN p.rank=1 THEN 1 ELSE 0 END) AS wins,MIN(p.rank) AS bestRank
    FROM game_session_players p JOIN game_sessions s ON s.id=p.session_id
    JOIN tournament_matches m ON m.id=s.match_id JOIN accounts a ON a.id=p.account_id
    WHERE m.tournament_id=? GROUP BY p.account_id ORDER BY score DESC,wins DESC,bestRank ASC`).all(tournament.id);
});

app.post('/v1/rooms', { preHandler: auth }, async (req, rep) => { try { const x = room.parse(req.body); const id = req.body.roomId || randomUUID(); const createdAt = now(); db.transaction(() => { db.prepare('INSERT INTO rooms(id,region,lobby_name,plugin_name,type_game,is_public,max_players,players_number,properties_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,x.region,x.lobbyName,x.pluginName||null,x.typeGame,x.isPublic?1:0,x.maxPlayers,1,JSON.stringify(x.properties),createdAt); db.prepare('INSERT INTO room_players(room_id,account_id,actor_number,nick,player_properties_json,joined_at) VALUES(?,?,?,?,?,?)').run(id,req.user.id,1,req.user.nick,'{}',createdAt); db.prepare('INSERT INTO room_events(room_id,event_name,payload_json,created_at) VALUES(?,?,?,?)').run(id,'player_joined',JSON.stringify({ userId:req.user.id, actorNumber:1 }),createdAt); })(); return rep.code(201).send({ roomId: id, ...x, PlayersNumber: 1, players: [{ userId:req.user.id, nick:req.user.nick, actorNumber:1, properties:{} }], properties: x.properties }); } catch (e) { return rep.code(400).send({ error: e.issues?.[0]?.message || e.message }); } });
app.get('/v1/rooms/:id', { preHandler: auth }, async (req, rep) => {
  const r = db.prepare('SELECT * FROM rooms WHERE id=?').get(req.params.id);
  if (!r) return rep.code(404).send({ error: 'sala não encontrada' });
  const membership = db.prepare('SELECT 1 FROM room_players WHERE room_id=? AND account_id=? AND left_at IS NULL').get(r.id,req.user.id);
  if (!r.is_public && !membership) return rep.code(403).send({ error:'sala privada' });
  const players = db.prepare("SELECT account_id AS userId,nick,actor_number AS actorNumber,player_properties_json AS properties FROM room_players WHERE room_id=? AND left_at IS NULL ORDER BY actor_number").all(r.id).map(x => ({ ...x, properties: json(x.properties, {}) }));
  return { roomId: r.id, region: r.region, lobbyName: r.lobby_name, pluginName: r.plugin_name, typeGame: r.type_game, isPublic: !!r.is_public, maxPlayers: r.max_players, PlayersNumber: players.length, players, properties: json(r.properties_json, {}) };
});

// Own-protocol matchmaking adapter. This is deliberately not a Photon/Quantum wire-protocol implementation.
function makeRoomForTickets(tickets) {
  const first = tickets[0];
  const filters = json(first.filter_json, {});
  const roomId = randomUUID();
  const roomProps = { ...filters.roomProperties, matchmaking: true, pluginType: first.plugin_type, gameType: first.game_type };
  db.prepare('INSERT INTO rooms(id,region,lobby_name,plugin_name,type_game,is_public,max_players,players_number,properties_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
    .run(roomId, first.region, filters.lobbyName || 'matchmaking', filters.pluginName || null, first.game_type || 'NORMAL', 1, filters.maxPlayers || 4, 0, JSON.stringify(roomProps), now());
  const addPlayer = db.prepare('INSERT OR IGNORE INTO room_players(room_id,account_id,actor_number,nick,player_properties_json,joined_at) VALUES(?,?,?,?,?,?)');
  const updateTicket = db.prepare("UPDATE matchmaking_tickets SET status='matched',room_id=? WHERE id=?");
  tickets.forEach((ticket, index) => {
    const a = account(ticket.account_id);
    addPlayer.run(roomId, ticket.account_id, index + 1, a?.nick || 'Player', '{}', now());
    updateTicket.run(roomId, ticket.id);
  });
  db.prepare('UPDATE rooms SET players_number=? WHERE id=?').run(tickets.length, roomId);
  return roomId;
}
app.post('/v1/matchmaking/tickets', { preHandler: auth }, async (req, rep) => {
  const body = req.body || {};
  const region = regions.includes(body.region) ? body.region : req.user.region;
  const pluginType = Number.isInteger(body.pluginType) && body.pluginType >= 0 && body.pluginType <= 7 ? body.pluginType : 0;
  const gameType = String(body.gameType || 'NORMAL').slice(0, 40);
  const maxPlayers = Math.max(2, Math.min(100, Number(body.maxPlayers) || 4));
  const minPlayers = Math.max(2, Math.min(maxPlayers, Number(body.minPlayers) || 2));
  const id = randomUUID();
  const filters = { minPlayers, maxPlayers, lobbyName: String(body.lobbyName || 'matchmaking').slice(0, 60), pluginName: body.pluginName ? String(body.pluginName).slice(0, 80) : null, roomProperties: body.roomProperties && typeof body.roomProperties === 'object' ? body.roomProperties : {} };
  const createTicket = db.transaction(() => {
    db.prepare("UPDATE matchmaking_tickets SET status='cancelled' WHERE account_id=? AND status='searching'").run(req.user.id);
    db.prepare('INSERT INTO matchmaking_tickets(id,account_id,region,cluster,plugin_type,game_type,filter_json,status,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id, req.user.id, region, body.cluster ? String(body.cluster).slice(0, 50) : null, pluginType, gameType, JSON.stringify(filters), 'searching', now(), new Date(Date.now() + 90000).toISOString());
    db.prepare("UPDATE matchmaking_tickets SET status='expired' WHERE status='searching' AND expires_at IS NOT NULL AND expires_at<?").run(now());
    const currentTicket = db.prepare('SELECT * FROM matchmaking_tickets WHERE id=?').get(id);
    const candidates = db.prepare("SELECT * FROM matchmaking_tickets WHERE status='searching' AND region=? AND cluster IS ? AND plugin_type=? AND game_type=? AND id<>? ORDER BY created_at LIMIT 500")
      .all(region, body.cluster ? String(body.cluster).slice(0, 50) : null, pluginType, gameType, id);
    const group = selectCompatibleTickets(currentTicket, candidates, maxPlayers);
    if (group.length >= minPlayers) return { roomId: makeRoomForTickets(group), status: 'matched' };
    return { roomId: null, status: 'searching' };
  });
  const result = createTicket();
  return rep.code(201).send({ ticketId: id, ...result, pollAfterMs: result.status === 'searching' ? 1500 : 0 });
});
app.get('/v1/matchmaking/tickets/:id', { preHandler: auth }, async (req, rep) => {
  const t = db.prepare('SELECT * FROM matchmaking_tickets WHERE id=? AND account_id=?').get(req.params.id, req.user.id);
  if (!t) return rep.code(404).send({ error: 'ticket não encontrado' });
  if (t.status === 'searching' && t.expires_at && Date.parse(t.expires_at) < Date.now()) db.prepare("UPDATE matchmaking_tickets SET status='expired' WHERE id=?").run(t.id);
  const fresh = db.prepare('SELECT * FROM matchmaking_tickets WHERE id=?').get(t.id);
  return { ticketId: fresh.id, status: fresh.status, roomId: fresh.room_id || null };
});
app.delete('/v1/matchmaking/tickets/:id', { preHandler: auth }, async (req, rep) => {
  const result = db.prepare("UPDATE matchmaking_tickets SET status='cancelled' WHERE id=? AND account_id=? AND status='searching'").run(req.params.id, req.user.id);
  return result.changes ? { ok: true, status: 'cancelled' } : rep.code(404).send({ error: 'ticket ativo não encontrado' });
});
app.post('/v1/rooms/:id/join', { preHandler: auth }, async (req, rep) => {
  const r = db.prepare('SELECT * FROM rooms WHERE id=?').get(req.params.id);
  if (!r) return rep.code(404).send({ error: 'sala não encontrada' });
  const existing = db.prepare('SELECT * FROM room_players WHERE room_id=? AND account_id=?').get(r.id,req.user.id);
  if (!r.is_public && (!existing || existing.left_at)) return rep.code(403).send({ error:'sala privada: convite ou associação necessária' });
  const join = db.transaction(() => {
    const current = db.prepare("SELECT COUNT(*) AS n FROM room_players WHERE room_id=? AND left_at IS NULL").get(r.id).n;
    const existing = db.prepare('SELECT * FROM room_players WHERE room_id=? AND account_id=?').get(r.id, req.user.id);
    if (existing && !existing.left_at) return { actorNumber: existing.actor_number, alreadyJoined: true };
    if (current >= r.max_players) throw new Error('sala lotada');
    const actorNumber = db.prepare('SELECT COALESCE(MAX(actor_number),0)+1 AS n FROM room_players WHERE room_id=?').get(r.id).n;
    db.prepare('INSERT INTO room_players(room_id,account_id,actor_number,nick,player_properties_json,joined_at,left_at) VALUES(?,?,?,?,?,?,NULL) ON CONFLICT(room_id,account_id) DO UPDATE SET actor_number=excluded.actor_number,nick=excluded.nick,joined_at=excluded.joined_at,left_at=NULL').run(r.id, req.user.id, actorNumber, req.user.nick, JSON.stringify(req.body?.properties || {}), now());
    db.prepare('UPDATE rooms SET players_number=? WHERE id=?').run(current + 1, r.id);
    db.prepare('INSERT INTO room_events(room_id,event_name,payload_json,created_at) VALUES(?,?,?,?)').run(r.id, 'player_joined', JSON.stringify({ userId: req.user.id, actorNumber }), now());
    return { actorNumber, alreadyJoined: false };
  });
  try { const result = join(); broadcast({ event: 'room.player_joined', roomId: r.id, userId: req.user.id, actorNumber: result.actorNumber }); return { ok: true, roomId: r.id, ...result }; }
  catch (e) { return rep.code(409).send({ error: e.message }); }
});
app.post('/v1/rooms/:id/leave', { preHandler: auth }, async (req, rep) => {
  const r = db.prepare('SELECT id FROM rooms WHERE id=?').get(req.params.id);
  if (!r) return rep.code(404).send({ error: 'sala não encontrada' });
  const leftAt = now();
  const result = db.prepare('UPDATE room_players SET left_at=? WHERE room_id=? AND account_id=? AND left_at IS NULL').run(leftAt, r.id, req.user.id);
  if (!result.changes) return rep.code(404).send({ error: 'jogador não está na sala' });
  const count = db.prepare('SELECT COUNT(*) AS n FROM room_players WHERE room_id=? AND left_at IS NULL').get(r.id).n;
  db.prepare('UPDATE rooms SET players_number=? WHERE id=?').run(count, r.id);
  db.prepare('INSERT INTO room_events(room_id,event_name,payload_json,created_at) VALUES(?,?,?,?)').run(r.id, 'player_left', JSON.stringify({ userId: req.user.id }), leftAt);
  broadcast({ event: 'room.player_left', roomId: r.id, userId: req.user.id });
  return { ok: true, roomId: r.id, playersNumber: count };
});
app.get('/v1/rooms/:id/events', { preHandler: auth }, async (req, rep) => {
  const member = db.prepare('SELECT 1 FROM room_players WHERE room_id=? AND account_id=? AND left_at IS NULL').get(req.params.id, req.user.id);
  if (!member) return rep.code(403).send({ error: 'entre na sala para consultar eventos' });
  const after = Math.max(0, Number(req.query?.after) || 0);
  return db.prepare('SELECT id,event_name AS event,payload_json AS payload,created_at AS createdAt FROM room_events WHERE room_id=? AND id>? ORDER BY id LIMIT 100').all(req.params.id, after).map(x => ({ ...x, payload: json(x.payload, {}) }));
});
app.post('/pusher/authenticate', { preHandler: auth }, async req => ({ auth: app.jwt.sign({ sub: req.user.id, socketId: req.body?.socket_id || '' }) }));
app.post('/pusher/authorize', { preHandler: auth }, async (req, rep) => { const socketId = String(req.body?.socket_id || ''); const channel = String(req.body?.channel_name || ''); if (!/^[0-9]+\.[0-9]+$/.test(socketId) || channel !== `private-user-${req.user.id}`) return rep.code(403).send({ error:'canal privado não autorizado' }); const secret = process.env.PUSHER_APP_SECRET; if (!secret || secret.length < 16) return rep.code(503).send({ error:'serviço de eventos não configurado' }); const signature = createHmac('sha256', secret).update(`${socketId}:${channel}`).digest('hex'); return { auth: `${process.env.PUSHER_APP_KEY || 'local'}:${signature}` }; });
app.post('/v1/admin/shop/items', { preHandler: admin }, async (req, rep) => {
  const b=req.body||{}; const id=String(b.id||''); const name=String(b.name||'').trim(); const itemType=String(b.itemType||'cosmetic'); const price=Number(b.priceGems);
  if (!/^[A-Za-z0-9._-]{2,80}$/.test(id) || !name || name.length>100 || !/^[A-Za-z0-9._-]{2,40}$/.test(itemType) || !Number.isInteger(price) || price<0 || price>10000000) return rep.code(400).send({ error:'dados do item inválidos' });
  try { db.prepare('INSERT INTO shop_items(id,name,description,item_type,price_gems,metadata_json,active,created_at) VALUES(?,?,?,?,?,?,1,?)').run(id,name,String(b.description||'').slice(0,500),itemType,price,JSON.stringify(b.metadata||{}),now()); return rep.code(201).send({ ok:true,id }); } catch { return rep.code(409).send({ error:'id de item já existe' }); }
});
app.post('/v1/admin/gems', { preHandler: admin }, async (req, rep) => { if (!Number.isInteger(req.body?.amount) || req.body.amount < 1 || req.body.amount > 1000000) return rep.code(400).send({ error: 'amount inválido' }); const target = account(req.body.accountId); if (!target) return rep.code(404).send({ error: 'conta não encontrada' }); const tx = db.transaction(() => { db.prepare('UPDATE accounts SET gems=gems+? WHERE id=?').run(req.body.amount, target.id); const balance = account(target.id).gems; db.prepare('INSERT INTO gems_ledger(account_id,amount,balance_after,reason,reference_id,actor_id,created_at) VALUES(?,?,?,?,?,?,?)').run(target.id, req.body.amount, balance, String(req.body.reason || 'admin_grant').slice(0,80), req.body.referenceId || null, req.user.id, now()); }); tx(); return { account: account(target.id) }; });
app.post('/v1/admin/ban', { preHandler: admin }, async (req, rep) => { const target = account(String(req.body?.accountId || '')); if (!target) return rep.code(404).send({ error: 'conta não encontrada' }); const reason = String(req.body?.reason || 'sem motivo').slice(0, 500); db.transaction(() => { db.prepare('UPDATE accounts SET banned=1,ban_reason=? WHERE id=?').run(reason, target.id); db.prepare('INSERT INTO audit(actor,action,payload,created_at) VALUES(?,?,?,?)').run(req.user.id, 'account.ban', JSON.stringify({ accountId: target.id, reason }), now()); })(); return { ok: true }; });
app.post('/v1/admin/unban', { preHandler: admin }, async (req, rep) => { const target = account(String(req.body?.accountId || '')); if (!target) return rep.code(404).send({ error: 'conta não encontrada' }); db.transaction(() => { db.prepare('UPDATE accounts SET banned=0,ban_reason=NULL WHERE id=?').run(target.id); db.prepare('INSERT INTO audit(actor,action,payload,created_at) VALUES(?,?,?,?)').run(req.user.id, 'account.unban', JSON.stringify({ accountId: target.id }), now()); })(); return { ok: true }; });
// Aliases observados no cliente Xenon/Stumble 0.56; as rotas modernas acima
// continuam sendo a implementação principal do serviço.
app.post('/v1/userLogin', async (req, rep) => localLogin(req, rep, true));
app.post('/v1/userConnect', async (req, rep) => localLogin(req, rep, true));
app.get('/v1/userGet', { preHandler: auth }, async req => ({ user: account(req.user.id), account: account(req.user.id) }));
app.get('/user/profile', { preHandler: auth }, async req => ({ user: account(req.user.id), account: account(req.user.id) }));
app.get('/user/inventory', { preHandler: auth }, async req => db.prepare("SELECT i.item_id AS itemId,i.quantity,i.acquired_at AS acquiredAt,s.name,s.description,s.item_type AS itemType,s.metadata_json AS metadata FROM inventory i JOIN shop_items s ON s.id=i.item_id WHERE i.account_id=? AND i.quantity>0 ORDER BY s.item_type,s.name").all(req.user.id).map(x => ({ ...x, metadata: json(x.metadata, {}) })));
app.get('/user/news', { preHandler: auth }, async () => ({ items: [], news: [] }));
app.get('/v1/notificationGetActive', { preHandler: auth }, async req => ({ notifications: db.prepare('SELECT id,type,payload_json AS payload,read_at AS readAt,created_at AS createdAt FROM notifications WHERE account_id=? AND read_at IS NULL ORDER BY id DESC LIMIT 100').all(req.user.id).map(x => ({ ...x, payload: json(x.payload, {}) })) }));
app.get('/v1/onlinecheck', async () => ({ ok: true, online: true, version: process.env.BACKEND_VERSION || '0.56.0' }));
function broadcast(x) { for (const c of clients) { if (x.roomId && c.roomId !== x.roomId) continue; try { c.send(JSON.stringify(x)); } catch { clients.delete(c); } } }
attachRealtime({ server: app.server, jwt: app.jwt, db, now, clients });
const port = Number(process.env.PORT || 8080); await app.listen({ port, host: '0.0.0.0' });
