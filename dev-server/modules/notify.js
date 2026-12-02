'use strict';
// Message texts (English + Filipino) and delivery adapters. Without credentials, messages stay in the outbox (visible to admins) and nothing is sent.
module.exports = function install(core) {
  const T = {
    otp: d => ({ en: `Your ClinicQ code is ${d.code}. It expires in 5 minutes. Do not share it.`, fil: `Ang iyong ClinicQ code ay ${d.code}. Mag-eexpire ito sa loob ng 5 minuto. Huwag itong ibahagi.` }),
    'appointment.confirmed': d => ({ en: `Booked: ${d.doctor ? 'Dr. ' + d.doctor.replace(/^Dr\.?\s*/i, '') + ', ' : ''}${d.when}.`, fil: `Naka-book na: ${d.when}.` }),
    'appointment.reminder': d => ({ en: `Reminder: your appointment is ${d.in === '1h' ? 'in 1 hour' : 'tomorrow'} (${d.when}).`, fil: `Paalala: ang iyong appointment ay ${d.in === '1h' ? 'sa loob ng 1 oras' : 'bukas'} (${d.when}).` }),
    'appointment.moved': d => ({ en: `Your appointment was moved to ${d.when}.`, fil: `Inilipat ang iyong appointment sa ${d.when}.` }),
    'doctor.delay': d => ({ en: `Ticket ${d.ticketNo}: the doctor is running about ${d.minutes} minutes late.`, fil: `Ticket ${d.ticketNo}: mga ${d.minutes} minuto pong mahuhuli ang doktor.` }),
    'session.closed': d => ({ en: `Ticket ${d.ticketNo} was cancelled because the clinic session closed. Please rebook.`, fil: `Nakansela ang ticket ${d.ticketNo} dahil nagsara na ang session. Pakibook muli.` }),
    'waitlist.offer': d => ({ en: `A slot opened (${d.when}). Open the app within ${d.minutes} minutes to take it.`, fil: `May bakanteng slot (${d.when}). Buksan ang app sa loob ng ${d.minutes} minuto para makuha ito.` }),
    'document.ready': d => ({ en: `New in your records: ${d.title}.`, fil: `Bago sa iyong records: ${d.title}.` }),
    'document.link': d => ({ en: `Your clinic shared a document. Open ${d.url} (code and birthdate needed).`, fil: `May ibinahaging dokumento ang klinika. Buksan ang ${d.url} (kailangan ang code at birthdate).` }),
    'upload.received': d => ({ en: `${d.count} new file(s) from a patient to review.`, fil: `${d.count} bagong file mula sa pasyente na ire-review.` }),
    'consult.waiting': d => ({ en: `${d.patient} is in the online waiting room.`, fil: `Nasa online waiting room na si ${d.patient}.` }),
    invite: d => d.url ? ({ en: `You have been invited to ClinicQ${d.org ? ' (' + d.org + ')' : ''}. Set your password here: ${d.url}  The link works once and expires in 3 days.`, fil: `Naimbitahan ka sa ClinicQ. Itakda ang iyong password dito: ${d.url}  Isang beses lang magagamit ang link at mag-eexpire sa loob ng 3 araw.` }) : ({ en: `You have been invited to ClinicQ${d.org ? ' (' + d.org + ')' : ''}. Ask your administrator for a password link.`, fil: `Naimbitahan ka sa ClinicQ. Humingi ng password link sa iyong administrator.` }),
    'password.reset': d => ({ en: `Reset your ClinicQ password: ${d.url}  The link works once and expires in ${d.minutes} minutes. If you did not ask for this, ignore this message.`, fil: `I-reset ang iyong ClinicQ password: ${d.url}  Isang beses lang magagamit ang link at mag-eexpire sa loob ng ${d.minutes} minuto. Kung hindi ikaw ang humiling nito, huwag itong pansinin.` }),
  };
  const orig = core.notify;
  core.notify = (channel, to, template, data) => { const n = orig(channel, to, template, data); const f = T[template]; n.text = f ? f(data || {}) : { en: template, fil: template }; n.status = 'QUEUED'; core.deliver(n); return n; };
  core.deliver = async n => {
    try {
      if (n.channel === 'SMS' && process.env.SEMAPHORE_API_KEY) {   // NOT exercised in tests: needs a Semaphore account
        const r = await fetch((process.env.SEMAPHORE_URL || 'https://api.semaphore.co') + '/api/v4/messages', { signal: AbortSignal.timeout(10000), method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ apikey: process.env.SEMAPHORE_API_KEY, number: n.to, message: n.text.en, sendername: process.env.SMS_SENDER || 'ClinicQ' }) }); n.status = r.ok ? 'SENT' : 'FAILED';
      } else if (n.channel === 'PUSH' && process.env.EXPO_PUSH && core.pushTokens && core.pushTokens.get(n.to)) {
        const r = await fetch((process.env.EXPO_PUSH_URL || 'https://exp.host') + '/--/api/v2/push/send', { signal: AbortSignal.timeout(10000), method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ to: core.pushTokens.get(n.to), title: 'ClinicQ', body: n.text.en }) }); n.status = r.ok ? 'SENT' : 'FAILED';
      } else n.status = 'OUTBOX_ONLY';
    } catch { n.status = 'FAILED'; }
  };
  core.pushTokens = new Map();
  core.route('POST', '/api/me/push-token', { roles: core.ROLES }, ({ user, body }) => { if (!/^ExponentPushToken\[.+\]$/.test(body.token || '')) throw core.httpErr(400, 'Not a valid push token'); core.pushTokens.set(user.id, body.token); return { ok: true }; });
};
