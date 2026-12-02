import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, Text, View, Vibration } from 'react-native';
import { Btn, Card, Chip } from './ui';
import { C } from './theme';
import { Config, Ticket, cancelTicket, getConfig, getTicket, issueTicket } from './api';

/** Patient: pick a service, get a number, watch your place, get alerted when called. */
export default function PatientScreen() {
  const [cfg, setCfg] = useState<Config | null>(null);
  const [svc, setSvc] = useState<number | null>(null);
  const [prio, setPrio] = useState('NONE');
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [err, setErr] = useState('');
  const prev = useRef('');

  useEffect(() => { getConfig().then(c => { setCfg(c); setSvc(c.services[0]?.id ?? null); }).catch(e => setErr(e.message)); }, []);
  useEffect(() => {
    if (!ticket || ['DONE', 'CANCELLED', 'NO_SHOW'].includes(ticket.status)) return;
    const h = setInterval(async () => {
      try { const t = await getTicket(ticket.id); if (t.status === 'CALLED' && prev.current !== 'CALLED') Vibration.vibrate([0, 400, 200, 400]); prev.current = t.status; setTicket(t); } catch { /* offline */ }
    }, 2000);
    return () => clearInterval(h);
  }, [ticket?.id, ticket?.status]);

  const take = async () => { setErr(''); try { prev.current = ''; setTicket(await issueTicket(svc!, prio)); } catch (e: any) { setErr(e.message); } };
  const leave = async () => { if (ticket) { try { await cancelTicket(ticket.id); } catch (e: any) { setErr(e.message); } setTicket(null); } };

  if (!cfg) return <Text style={{ padding: 24 }}>{err || 'Loading…'}</Text>;
  if (ticket) {
    const called = ticket.status === 'CALLED' || ticket.status === 'SERVING';
    return (
      <ScrollView contentContainerStyle={{ padding: 16 }}>
        <Card style={{ alignItems: 'center', backgroundColor: called ? C.ok : C.card }}>
          <Text style={{ color: called ? '#fff' : C.mut }}>{called ? 'It is your turn' : 'Your number'}</Text>
          <Text accessibilityLabel={`Ticket ${ticket.ticketNo}`} style={{ fontSize: 56, fontWeight: '800', color: called ? '#fff' : C.pri }}>{ticket.ticketNo}</Text>
          {called ? <Text style={{ color: '#fff', fontSize: 22 }}>Please go to {ticket.servicePoint}</Text>
            : ticket.status === 'WAITING' ? <Text style={{ color: C.ink }}>{(ticket.position ?? 1) - 1} ahead · about {ticket.etaMinutes} min</Text>
            : <Text style={{ color: C.mut }}>{ticket.status.replace('_', ' ').toLowerCase()}</Text>}
        </Card>
        {ticket.status === 'WAITING' && <Btn kind="bad" label="Leave the queue" onPress={leave} />}
        {['DONE', 'NO_SHOW', 'CANCELLED'].includes(ticket.status) && <Btn label="Get another number" onPress={() => setTicket(null)} />}
        {!!err && <Text style={{ color: C.bad }}>{err}</Text>}
      </ScrollView>
    );
  }
  return (
    <ScrollView contentContainerStyle={{ padding: 16 }}>
      <Text style={{ fontSize: 22, fontWeight: '700', color: C.ink }}>{cfg.branch.name}</Text>
      <Text style={{ color: C.mut, marginBottom: 8 }}>What do you need today?</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{cfg.services.map(s => <Chip key={s.id} label={s.name} active={svc === s.id} onPress={() => setSvc(s.id)} />)}</View>
      <Text style={{ color: C.mut, marginTop: 12 }}>Priority (if it applies)</Text>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{Object.entries(cfg.priorityClasses).map(([k, v]) => <Chip key={k} label={v.label} active={prio === k} onPress={() => setPrio(k)} />)}</View>
      <Btn label="Get my number" onPress={take} disabled={svc == null} />
      {!!err && <Text style={{ color: C.bad }}>{err}</Text>}
    </ScrollView>
  );
}
