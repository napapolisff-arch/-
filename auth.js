import { nanoid } from 'nanoid';
import { db, now } from './db.js';

export const DEFAULT_NICK = 'fish-player';
export const DISPLAY_PREFIX = '.gg/sgfish<sup><color=blue>#';

export function displayNick(code) {
  return `${DISPLAY_PREFIX}${String(code).padStart(4, '0').slice(-4)}`;
}

function newCode() {
  let code;
  do code = String(Math.floor(Math.random() * 10000)).padStart(4, '0');
  while (db.prepare('SELECT 1 FROM accounts WHERE nick_code=?').get(code));
  return code;
}

// Remove tags rich-text (<color=...>, <sup>, etc.) e códigos hex para uso normal no jogo
export function sanitizePlainNick(rawNick) {
  const cleaned = String(rawNick ?? '')
    .replace(/<[^>]*>/g, '')
    .replace(/#[0-9a-fA-F]{3,8}\b/g, '')
    .trim();
  return cleaned || DEFAULT_NICK;
}

export function hasColorOrRichText(rawNick) {
  const s = String(rawNick ?? '');
  return /<[^>]*>/.test(s) || /#[0-9a-fA-F]{3,8}\b/.test(s);
}

export function createAccount(nick, region) {
  const id = nanoid(16);
  const code = newCode();
  const safeNick = sanitizePlainNick(nick);
  const baseDisplay = displayNick(code);

  db.prepare(
    'INSERT INTO accounts(id,nick,display_nick,nick_code,region,created_at) VALUES(?,?,?,?,?,?)'
  ).run(id, safeNick, baseDisplay, code, region, now());

  return account(id);
}

export function account(id) {
  let a = db.prepare('SELECT * FROM accounts WHERE id=?').get(id);
  if (a && !a.nick_code) {
    const code = newCode();
    db.prepare('UPDATE accounts SET nick_code=?,display_nick=? WHERE id=?').run(
      code,
      displayNick(code),
      id
    );
    a = db.prepare('SELECT * FROM accounts WHERE id=?').get(id);
  }
  return a;
}

// Troca de nick normal no jogo: bloqueia cores/tags e mantém display_nick padrão
export function updateCleanNick(id, nick) {
  if (hasColorOrRichText(nick)) {
    throw Object.assign(
      new Error('nicks coloridos só podem ser definidos pelo bot do Discord'),
      { statusCode: 403 }
    );
  }

  const safeNick = sanitizePlainNick(nick);
  const current = account(id);
  const code = current?.nick_code || newCode();

  db.prepare('UPDATE accounts SET nick=?, display_nick=? WHERE id=?').run(
    safeNick,
    displayNick(code),
    id
  );

  return account(id);
}

// Função exclusiva para o bot do Discord (quando o usuário tem DISCORD_SET_NICK_ROLE_ID)
export function setColoredDisplayNick(id, customDisplayNick, plainNick = null) {
  const current = account(id);
  if (!current) {
    throw Object.assign(new Error('conta não encontrada'), { statusCode: 404 });
  }

  const nextNick = plainNick ? sanitizePlainNick(plainNick) : current.nick || DEFAULT_NICK;
  const nextDisplay = String(customDisplayNick ?? '').trim() || displayNick(current.nick_code || newCode());

  db.prepare('UPDATE accounts SET nick=?, display_nick=? WHERE id=?').run(
    nextNick,
    nextDisplay,
    id
  );

  return account(id);
}

export function requireActive(a) {
  if (!a) throw Object.assign(new Error('conta não encontrada'), { statusCode: 404 });
  if (a.banned) {
    throw Object.assign(
      new Error(`você foi banido: ${a.ban_reason || 'sem motivo informado'}`),
      { statusCode: 403 }
    );
  }
}
