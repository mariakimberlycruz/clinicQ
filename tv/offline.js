// Offline walk-in outbox. Tickets taken while the internet is down get a temporary paper number (OFF-1, OFF-2...)
// and are sent to the server later. Each has a clientRef so a retry can never create two real tickets.
(function () {
  const KEY = 'clinicq.outbox.v1';
  const read = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } };
  const write = a => localStorage.setItem(KEY, JSON.stringify(a));
  const ref = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random());
  const Outbox = {
    list: read,
    add(body) { const a = read(); const n = (a.reduce((m, x) => Math.max(m, x.n), 0)) + 1; const item = { n, tempNo: 'OFF-' + n, clientRef: ref(), body: { ...body, issuedOfflineAt: new Date().toISOString() }, at: new Date().toISOString() }; a.push(item); write(a); return item; },
    async flush(send) { // send(body)->Promise; returns {sent, left}
      let sent = 0; for (const it of read()) { try { await send({ ...it.body, clientRef: it.clientRef }); write(read().filter(x => x.clientRef !== it.clientRef)); sent++; } catch (e) { if (e && e.network) break; if (e && e.status >= 400 && e.status < 500) { const a = read().map(x => x.clientRef === it.clientRef ? { ...x, error: e.message } : x); write(a); } else break; } }
      return { sent, left: read().length };
    },
    isNetworkError: e => e instanceof TypeError,
  };
  window.Outbox = Outbox;
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
})();
