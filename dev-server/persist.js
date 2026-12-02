'use strict';
// Saves and restores all state to DATA_DIR/state.json (atomic write). Good for the dev server and small pilots; the real system uses SQL Server.
const fs = require('node:fs'); const path = require('node:path'); const { DatabaseSync } = require('node:sqlite');
const enc = (k, v) => v instanceof Map ? { __t: 'Map', v: [...v] } : v instanceof Set ? { __t: 'Set', v: [...v] } : v instanceof Date ? { __t: 'Date', v: v.toISOString() } : (typeof v === 'object' && v && v.type === 'Buffer' && Array.isArray(v.data)) ? v : v;
const dec = (k, v) => v && v.__t === 'Map' ? new Map(v.v) : v && v.__t === 'Set' ? new Set(v.v) : v && v.__t === 'Date' ? new Date(v.v) : v;
function snapshot(core) {
  const e = core.engine; const file = path.join(core.dataDir, 'state.json'); fs.mkdirSync(core.dataDir, { recursive: true });
  const state = { v: 1, db: { ...core.db, files: undefined, loginFails: undefined, otps: undefined }, engine: { cfg: e.cfg, tickets: e.tickets, counters: e.counters, ratio: e.ratio, points: e.points, events: e.events.slice(-500), durations: e.durations, epochs: e.epochs, seq: e.seq } };
  const json = JSON.stringify(state, enc); const d = open(core.dataDir);
  d.exec('BEGIN IMMEDIATE'); try { d.prepare('INSERT INTO state(id,saved_at,body) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET saved_at=excluded.saved_at,body=excluded.body').run(new Date().toISOString(), json); d.prepare('INSERT INTO history(saved_at,body) VALUES(?,?)').run(new Date().toISOString(), json); d.exec('DELETE FROM history WHERE id NOT IN (SELECT id FROM history ORDER BY id DESC LIMIT 5)'); d.exec('COMMIT'); } catch (e) { d.exec('ROLLBACK'); throw e; }
  return path.join(core.dataDir, 'clinicq.db');
}
const dbs = new Map();
function open(dir) { if (dbs.has(dir)) return dbs.get(dir); fs.mkdirSync(dir, { recursive: true }); const d = new DatabaseSync(path.join(dir, 'clinicq.db')); d.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1),saved_at TEXT,body TEXT); CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY AUTOINCREMENT,saved_at TEXT,body TEXT)'); dbs.set(dir, d); return d; }
function closeDb(dir) { const d = dbs.get(dir); if (d) { try { d.close(); } catch {} dbs.delete(dir); } }
function load(core) {
  const d = open(core.dataDir); const r = d.prepare('SELECT body FROM state WHERE id=1').get(); if (r) return r.body;
  const old = path.join(core.dataDir, 'state.json'); if (fs.existsSync(old)) return fs.readFileSync(old, 'utf8'); // one-time migration from the old JSON file
  return null;
}
function restore(core) {
  const body = load(core); if (!body) return false; const s = JSON.parse(body, dec); const e = core.engine;
  for (const [k, v] of Object.entries(s.db)) if (v !== undefined) core.db[k] = v;
  e.cfg = s.engine.cfg; e.tickets = s.engine.tickets; e.counters = s.engine.counters; e.ratio = s.engine.ratio; e.points = s.engine.points; e.events = s.engine.events; e.durations = s.engine.durations; e.epochs = s.engine.epochs; e.seq = s.engine.seq;
  for (const t of e.tickets.values()) { for (const f of ['createdAt', 'calledAt', 'startedAt', 'endedAt', 'appointmentSlot']) if (t[f] && !(t[f] instanceof Date)) t[f] = new Date(t[f]); } return true;
}
module.exports = { snapshot, restore, closeDb };
