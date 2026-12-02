const { QueueEngine } = require('./engine'); const { createServer } = require('./server');
// Starts a server with a controllable clock and returns a tiny API client.
async function boot({ start = '2026-12-01T01:00:00Z', tokenTtl = null } = {}) {
  let t = Date.parse(start); const engine = new QueueEngine(undefined, () => new Date(t));
  const srv = createServer(engine, { devOtp: true, noRateLimit: true, noJobs: true }); await new Promise(r => srv.listen(0, r)); srv.unref(); const base = `http://127.0.0.1:${srv.address().port}`;
  const core = createServer.lastCore; if (tokenTtl) core.tokenTtl = tokenTtl;
  const call = async (method, path, body, token) => {
    const h = { 'content-type': 'application/json' }; if (token === 'dev') h['x-staff-token'] = 'dev-staff'; else if (token) h.authorization = 'Bearer ' + token;
    const r = await fetch(base + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    let b = null; if (r.status !== 204) { const tx = await r.text(); try { b = JSON.parse(tx); } catch { b = tx; } } return { s: r.status, b };
  };
  const api = { get: (p, tk) => call('GET', p, undefined, tk), post: (p, b, tk) => call('POST', p, b ?? {}, tk), put: (p, b, tk) => call('PUT', p, b, tk), del: (p, tk) => call('DELETE', p, undefined, tk) };
  const login = async (email, password) => (await api.post('/api/auth/login', { email, password })).b.token;
  const mkUser = async (role, name, email, extra = {}) => { const r = await api.post('/api/users', { role, name, email, password: 'Passw0rd!x', ...extra }, 'dev'); if (r.s !== 201) throw new Error(JSON.stringify(r)); return { ...r.b, token: await login(email, 'Passw0rd!x') }; };
  const patient = async (mobile, extra = {}) => { const o = await api.post('/api/auth/otp/request', { mobile }); const v = await api.post('/api/auth/otp/verify', { mobile, code: o.b.devCode, ...extra }); return { ...v.b, token: v.b.token }; };
  return { engine, core, base, api, login, mkUser, patient, set: i => (t = Date.parse(i)), tick: m => (t += m * 60000), close: () => { srv.closeAllConnections(); srv.close(); } };
}
module.exports = { boot };
