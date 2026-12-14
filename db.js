import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const file = process.env.DATABASE_FILE || './data/stumble.db';
mkdirSync(dirname(file), { recursive: true });
export const db = new Database(file);
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS accounts (
 id TEXT PRIMARY KEY, nick TEXT NOT NULL UNIQUE, region TEXT NOT NULL DEFAULT 'south_america',
 gems INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0, ban_reason TEXT,
 created_at TEXT NOT NULL, display_nick TEXT, nick_code TEXT
);
CREATE TABLE IF NOT EXISTS friends(account_id TEXT, friend_id TEXT, status TEXT NOT NULL DEFAULT 'pending', PRIMARY KEY(account_id,friend_id));
CREATE TABLE IF NOT EXISTS friend_requests(id INTEGER PRIMARY KEY AUTOINCREMENT, from_id TEXT NOT NULL, to_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(from_id,to_id));
CREATE INDEX IF NOT EXISTS idx_friend_requests_to ON friend_requests(to_id,status);
CREATE TABLE IF NOT EXISTS shop_items(id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', item_type TEXT NOT NULL, price_gems INTEGER NOT NULL CHECK(price_gems>=0), metadata_json TEXT NOT NULL DEFAULT '{}', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS inventory(account_id TEXT NOT NULL, item_id TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 0 CHECK(quantity>=0), acquired_at TEXT NOT NULL, PRIMARY KEY(account_id,item_id));
CREATE TABLE IF NOT EXISTS shop_purchases(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, item_id TEXT NOT NULL, quantity INTEGER NOT NULL, total_gems INTEGER NOT NULL, idempotency_key TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(account_id,idempotency_key));
CREATE INDEX IF NOT EXISTS idx_inventory_account ON inventory(account_id);
CREATE TABLE IF NOT EXISTS tournaments(
 id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, description TEXT, banner_url TEXT,
 entry_gems INTEGER NOT NULL DEFAULT 0, max_players INTEGER NOT NULL, team_size INTEGER NOT NULL DEFAULT 1,
 starts_at TEXT NOT NULL, duration_days INTEGER, prize_json TEXT NOT NULL, rounds_json TEXT NOT NULL,
 allowed_emotes_json TEXT NOT NULL, created_by TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL,
 invitation_open_time TEXT, registration_open_time TEXT, invitation_close_time TEXT, is_invitation_only INTEGER DEFAULT 0,
 season INTEGER DEFAULT 0, season_part INTEGER DEFAULT 0, phase_count INTEGER DEFAULT 1, round_count INTEGER DEFAULT 1,
 sponsor_name TEXT, sponsor_image_url TEXT, tournament_name TEXT, replay_url TEXT, stream_url TEXT,
 highlights_url TEXT, policy_url TEXT, icon_url TEXT, image_url TEXT, theme_color TEXT, additional_description TEXT,
 private_code TEXT, custom_properties_json TEXT DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS tournament_players(tournament_id TEXT, account_id TEXT, joined_at TEXT NOT NULL, checked_in INTEGER DEFAULT 0, final_place INTEGER, prize_delivered INTEGER DEFAULT 0, PRIMARY KEY(tournament_id,account_id));
CREATE TABLE IF NOT EXISTS tournament_matches(id TEXT PRIMARY KEY, tournament_id TEXT NOT NULL, match_id INTEGER NOT NULL, phase_id INTEGER DEFAULT 1, group_id INTEGER DEFAULT 0, round_id INTEGER DEFAULT 1, secret TEXT NOT NULL, deadline TEXT, status INTEGER NOT NULL DEFAULT 0, played_game_count INTEGER DEFAULT 0, game_count INTEGER DEFAULT 1, room_id TEXT, users_json TEXT NOT NULL DEFAULT '[]', properties_json TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS game_sessions(id TEXT PRIMARY KEY, match_id TEXT NOT NULL, room_id TEXT, started_at TEXT, finished_at TEXT, results_json TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS rooms(id TEXT PRIMARY KEY, region TEXT NOT NULL, lobby_name TEXT NOT NULL DEFAULT 'default', plugin_name TEXT, type_game TEXT, is_public INTEGER DEFAULT 1, max_players INTEGER NOT NULL, players_number INTEGER DEFAULT 0, properties_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT,actor TEXT,action TEXT,payload TEXT,created_at TEXT NOT NULL);
`);
db.exec(`
CREATE TABLE IF NOT EXISTS auth_identities(provider TEXT NOT NULL, provider_user_id TEXT NOT NULL, account_id TEXT NOT NULL, metadata_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, PRIMARY KEY(provider,provider_user_id));
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, access_token_hash TEXT NOT NULL, refresh_token_hash TEXT, device_id TEXT, platform INTEGER, expires_at TEXT NOT NULL, revoked_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notifications(id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', read_at TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY AUTOINCREMENT, reporter_id TEXT NOT NULL, reported_id TEXT NOT NULL, reason INTEGER NOT NULL, game_session_id TEXT, tournament_match_id TEXT, tournament_id TEXT, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS gems_ledger(id INTEGER PRIMARY KEY AUTOINCREMENT, account_id TEXT NOT NULL, amount INTEGER NOT NULL, balance_after INTEGER NOT NULL, reason TEXT NOT NULL, reference_id TEXT, actor_id TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tournament_phases(id INTEGER PRIMARY KEY AUTOINCREMENT, tournament_id TEXT NOT NULL, phase_id INTEGER NOT NULL, name TEXT, status TEXT NOT NULL DEFAULT 'pending', starts_at TEXT, ends_at TEXT, settings_json TEXT NOT NULL DEFAULT '{}', UNIQUE(tournament_id,phase_id));
CREATE TABLE IF NOT EXISTS tournament_rounds(id INTEGER PRIMARY KEY AUTOINCREMENT, tournament_id TEXT NOT NULL, phase_id INTEGER NOT NULL, round_id INTEGER NOT NULL, unique_id TEXT, map_id TEXT, name TEXT, friendly_name TEXT, analytics_name TEXT, share_code TEXT, settings_json TEXT NOT NULL DEFAULT '{}', UNIQUE(tournament_id,phase_id,round_id));
CREATE TABLE IF NOT EXISTS tournament_prizes(id INTEGER PRIMARY KEY AUTOINCREMENT, tournament_id TEXT NOT NULL, place_from INTEGER NOT NULL, place_to INTEGER NOT NULL, item_type INTEGER NOT NULL, amount TEXT NOT NULL, external_id TEXT, delivered_at TEXT);
CREATE TABLE IF NOT EXISTS tournament_invites(id INTEGER PRIMARY KEY AUTOINCREMENT, tournament_id TEXT NOT NULL, account_id TEXT NOT NULL, status INTEGER NOT NULL DEFAULT 0, accepted_at TEXT, declined_at TEXT, checked_in INTEGER NOT NULL DEFAULT 0, final_place INTEGER, prize_delivered INTEGER NOT NULL DEFAULT 0, UNIQUE(tournament_id,account_id));
CREATE TABLE IF NOT EXISTS tournament_parties(id TEXT PRIMARY KEY, tournament_id TEXT NOT NULL, owner_id TEXT NOT NULL, code TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tournament_party_members(party_id TEXT NOT NULL, account_id TEXT NOT NULL, team_id INTEGER DEFAULT 0, status TEXT NOT NULL DEFAULT 'joined', joined_at TEXT NOT NULL, PRIMARY KEY(party_id,account_id));
CREATE TABLE IF NOT EXISTS match_users(match_id TEXT NOT NULL, account_id TEXT NOT NULL, team_id INTEGER DEFAULT 0, checked_in INTEGER NOT NULL DEFAULT 0, connected INTEGER NOT NULL DEFAULT 0, user_score INTEGER DEFAULT 0, team_score INTEGER DEFAULT 0, user_points INTEGER DEFAULT 0, team_points INTEGER DEFAULT 0, match_points INTEGER DEFAULT 0, is_winner INTEGER DEFAULT 0, nick TEXT, PRIMARY KEY(match_id,account_id));
CREATE TABLE IF NOT EXISTS matchmaking_tickets(id TEXT PRIMARY KEY, account_id TEXT NOT NULL, party_id TEXT, region TEXT NOT NULL, cluster TEXT, plugin_type INTEGER NOT NULL DEFAULT 0, game_type TEXT, pool_id INTEGER, filter_json TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'searching', room_id TEXT, created_at TEXT NOT NULL, expires_at TEXT);
CREATE TABLE IF NOT EXISTS room_players(room_id TEXT NOT NULL, account_id TEXT NOT NULL, actor_number INTEGER, nick TEXT, player_properties_json TEXT NOT NULL DEFAULT '{}', joined_at TEXT NOT NULL, left_at TEXT, PRIMARY KEY(room_id,account_id));
CREATE TABLE IF NOT EXISTS room_events(id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL, event_name TEXT NOT NULL, payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS game_session_players(session_id TEXT NOT NULL, account_id TEXT NOT NULL, rank INTEGER, score INTEGER DEFAULT 0, outcome_json TEXT NOT NULL DEFAULT '{}', season INTEGER DEFAULT 0, PRIMARY KEY(session_id,account_id));
CREATE TABLE IF NOT EXISTS replay_files(session_id TEXT PRIMARY KEY, metadata_json TEXT NOT NULL DEFAULT '{}', data BLOB, submitted_at TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id,revoked_at);
CREATE INDEX IF NOT EXISTS idx_notifications_account ON notifications(account_id,read_at);
CREATE INDEX IF NOT EXISTS idx_tournament_phase ON tournament_phases(tournament_id,phase_id);
CREATE INDEX IF NOT EXISTS idx_matchmaking_search ON matchmaking_tickets(status,region,cluster,plugin_type,game_type);
CREATE INDEX IF NOT EXISTS idx_room_players ON room_players(room_id,left_at);

CREATE TABLE IF NOT EXISTS parties (
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open',
 max_players INTEGER NOT NULL DEFAULT 4, party_type TEXT NOT NULL DEFAULT 'normal',
 properties_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS party_members (
 party_id TEXT NOT NULL, account_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member',
 joined_at TEXT NOT NULL, PRIMARY KEY(party_id,account_id)
);
CREATE TABLE IF NOT EXISTS tournament_party_invites (
 id INTEGER PRIMARY KEY AUTOINCREMENT, party_id TEXT NOT NULL, from_id TEXT NOT NULL,
 to_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL, UNIQUE(party_id,to_id)
);
CREATE TABLE IF NOT EXISTS party_invites (
 id INTEGER PRIMARY KEY AUTOINCREMENT, party_id TEXT NOT NULL, from_id TEXT NOT NULL,
 to_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL, UNIQUE(party_id,to_id)
);
CREATE INDEX IF NOT EXISTS idx_party_members_account ON party_members(account_id);
CREATE INDEX IF NOT EXISTS idx_party_invites_to ON party_invites(to_id,status);
CREATE INDEX IF NOT EXISTS idx_tournament_party_invites_to ON tournament_party_invites(to_id,status);


`);
for (const sql of [
  'ALTER TABLE accounts ADD COLUMN display_nick TEXT', 'ALTER TABLE accounts ADD COLUMN nick_code TEXT',
  'ALTER TABLE tournaments ADD COLUMN private_code TEXT', 'ALTER TABLE tournaments ADD COLUMN custom_properties_json TEXT DEFAULT \'{}\'',
  'ALTER TABLE tournament_players ADD COLUMN checked_in INTEGER DEFAULT 0', 'ALTER TABLE tournament_players ADD COLUMN final_place INTEGER',
  'ALTER TABLE tournament_players ADD COLUMN prize_delivered INTEGER DEFAULT 0',
  'ALTER TABLE game_session_players ADD COLUMN season INTEGER DEFAULT 0'
]) { try { db.exec(sql); } catch (e) { if (!String(e.message).includes('duplicate column')) throw e; } }
db.exec('CREATE INDEX IF NOT EXISTS idx_game_session_players_season ON game_session_players(account_id,season)');
export const now = () => new Date().toISOString();
