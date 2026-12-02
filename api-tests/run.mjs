// Runs the .NET API against a real SQL Server: creates a scratch database, applies db/*.sql in order, starts the API, runs the tests over HTTP, cleans up.
//   node api-tests/run.mjs                 (all tests)
//   node api-tests/run.mjs auth queue      (only api-tests/auth*.test.mjs and queue*.test.mjs)
// Settings (environment): CQ_SQL_SERVER (default localhost), CQ_SQL_USER / CQ_SQL_PASSWORD (default: Windows login), CQ_DB (default clinicq_api_test),
//   CQ_PORT (default 5099), CQ_KEEP=1 keeps the database, CQ_NO_BUILD=1 skips `dotnet build`. Use a different CQ_DB and CQ_PORT to run two copies side by side.
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const DB = process.env.CQ_DB || 'clinicq_api_test', PORT = process.env.CQ_PORT || '5099', SERVER = process.env.CQ_SQL_SERVER || 'localhost';
const SMTP_PORT = process.env.CQ_SMTP_PORT || String(Number(PORT) + 1000);   // tests that check email start a tiny fake SMTP server here
const auth = process.env.CQ_SQL_USER ? ['-U', process.env.CQ_SQL_USER, '-P', process.env.CQ_SQL_PASSWORD || ''] : ['-E'];
const sql = (...a) => spawnSync('sqlcmd', ['-S', SERVER, '-C', '-b', '-I', ...auth, ...a], { encoding: 'utf8' });
const must = (r, what) => { if (r.status !== 0) { console.error(`FAILED: ${what}\n${r.stdout}${r.stderr}`); process.exit(1); } };

console.log(`Database ${DB} on ${SERVER}, API on port ${PORT}`);
must(sql('-Q', `IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}]; END; CREATE DATABASE [${DB}];`), 'create database');
for (const f of readdirSync(path.join(root, 'db')).filter(f => /^\d+_.*\.sql$/.test(f)).sort()) { process.stdout.write(`  applying ${f}\n`); must(sql('-d', DB, '-i', path.join(root, 'db', f)), f); }
if (!process.env.CQ_NO_BUILD) { const b = spawnSync('dotnet', ['build', path.join(root, 'api'), '-nologo', '-v', 'q'], { encoding: 'utf8' }); if (b.status !== 0) { console.error(b.stdout + b.stderr); process.exit(1); } }

const conn = process.env.CQ_SQL_USER ? `Server=${SERVER};Database=${DB};User Id=${process.env.CQ_SQL_USER};Password=${process.env.CQ_SQL_PASSWORD};TrustServerCertificate=True` : `Server=${SERVER};Database=${DB};Integrated Security=true;TrustServerCertificate=True`;
const env = { ...process.env, ASPNETCORE_ENVIRONMENT: 'Development', ASPNETCORE_URLS: `http://127.0.0.1:${PORT}`, ConnectionStrings__Default: conn, Dev__StaffToken: 'dev-staff', Dev__ShowOtp: 'true', RateLimit__Enabled: 'false', Logging__LogLevel__Default: 'Warning', Online__AutoRefundLate: 'false', Web__Root: path.join(root, 'tv'), Notify__Smtp__Host: '127.0.0.1', Notify__Smtp__Port: SMTP_PORT, Notify__Smtp__Ssl: 'false', Notify__Smtp__From: 'no-reply@clinicq.test', App__PublicUrl: `http://127.0.0.1:${PORT}`,
  Jwt__Secret: 'test-secret-test-secret-test-secret-123456', BOOTSTRAP_ADMIN_EMAIL: 'admin@test.ph', BOOTSTRAP_ADMIN_PASSWORD: 'Admin!2345678' };
const bin = path.join(root, 'api', 'bin', 'Debug', 'net10.0');
const api = spawn('dotnet', [path.join(bin, 'ClinicQ.Api.dll')], { env, cwd: bin, stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; api.stdout.on('data', d => (log += d)); api.stderr.on('data', d => (log += d));
const stop = () => { api.kill(); if (!process.env.CQ_KEEP) sql('-Q', `IF DB_ID('${DB}') IS NOT NULL BEGIN ALTER DATABASE [${DB}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${DB}]; END`); };
process.on('SIGINT', () => { stop(); process.exit(130); });

const url = `http://127.0.0.1:${PORT}`;
let up = false; for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(url + '/api/config')).ok; } catch { await new Promise(r => setTimeout(r, 500)); } }
if (!up) { console.error('API did not start:\n' + log); stop(); process.exit(1); }

const want = process.argv.slice(2);
const files = readdirSync(import.meta.dirname).filter(f => f.endsWith('.test.mjs') && (!want.length || want.some(w => f.startsWith(w)))).map(f => path.join(import.meta.dirname, f));
const testEnv = { ...env, API_URL: url, ADMIN_EMAIL: 'admin@test.ph', ADMIN_PASSWORD: 'Admin!2345678', STAFF_TOKEN: 'dev-staff', CQ_DB: DB, CQ_SERVER: SERVER, SMTP_PORT };
// async spawn: a synchronous one would stop this process from reading the API's output while the tests run
const code = await new Promise(res => spawn('node', ['--test', '--test-concurrency=1', ...files], { env: testEnv, stdio: 'inherit' }).on('exit', c => res(c ?? 1)));
if (code !== 0) { await new Promise(r => setTimeout(r, 500)); console.error('\n--- API log (last 40 lines) ---\n' + log.split('\n').slice(-40).join('\n')); }
stop(); process.exit(code);
