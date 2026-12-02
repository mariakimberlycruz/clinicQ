import React, { useCallback, useEffect, useState } from 'react';
import { Linking, ScrollView, Text, TextInput, View } from 'react-native';
import { Btn, Card, Chip } from './ui';
import { C } from './theme';
import { Appt, Provider, Slot, book, cancelAppt, checkIn, checkout, joinOnline, myAppointments, providers, slots } from './api2';

export default function AppointmentsScreen() {
  const [pv, setPv] = useState<Provider[]>([]); const [sel, setSel] = useState<Provider | null>(null); const [date, setDate] = useState(''); const [mode, setMode] = useState<'IN_PERSON' | 'ONLINE'>('IN_PERSON');
  const [sl, setSl] = useState<Slot[]>([]); const [time, setTime] = useState(''); const [list, setList] = useState<Appt[]>([]); const [msg, setMsg] = useState('');
  const refresh = useCallback(() => { myAppointments().then(setList).catch(e => setMsg(e.message)); }, []);
  useEffect(() => { providers().then(p => { setPv(p); setSel(p[0] ?? null); }).catch(e => setMsg(e.message)); refresh(); }, [refresh]);
  useEffect(() => { setTime(''); if (sel && date.length === 10 && sel.clinicIds[0]) slots(sel.id, sel.clinicIds[0], date).then(setSl).catch(e => setMsg(e.message)); else setSl([]); }, [sel, date]);
  const act = async (f: () => Promise<string | void>) => { try { const m = await f(); if (m) setMsg(m); refresh(); } catch (e) { setMsg((e as Error).message); } };
  return (
    <ScrollView contentContainerStyle={{ padding: 12 }}>
      <Card>
        <Text style={{ fontWeight: '800', color: C.ink, fontSize: 18 }}>Book a visit</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{pv.map(p => <Chip key={p.id} label={p.name} active={sel?.id === p.id} onPress={() => setSel(p)} />)}</View>
        <TextInput value={date} onChangeText={setDate} placeholder="Date YYYY-MM-DD" accessibilityLabel="Date" style={{ borderWidth: 1, borderColor: C.line, borderRadius: 10, padding: 12, backgroundColor: '#fff', marginVertical: 6 }} />
        <View style={{ flexDirection: 'row' }}><Chip label="In person" active={mode === 'IN_PERSON'} onPress={() => setMode('IN_PERSON')} /><Chip label="Online (pay first)" active={mode === 'ONLINE'} onPress={() => setMode('ONLINE')} /></View>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{sl.map(s => <Chip key={s.time} label={s.available ? s.time : `${s.time} (taken)`} active={time === s.time} onPress={() => s.available && setTime(s.time)} />)}</View>
        <Btn disabled={!sel || !time} label="Book" onPress={() => act(async () => {
          if (!sel) return; const a = await book({ providerId: sel.id, clinicId: sel.clinicIds[0], date, time, mode });
          if (a.status === 'PENDING_PAYMENT') { const c = await checkout(a.id); await Linking.openURL(c.url); return `Pay ₱${c.amount} to confirm your visit.`; } return 'Booked. We will remind you by SMS.';
        })} />
      </Card>
      {!!msg && <Text accessibilityLiveRegion="polite" style={{ color: C.mut, margin: 8 }}>{msg}</Text>}
      <Text style={{ fontWeight: '800', color: C.ink, fontSize: 18, marginTop: 8 }}>My visits</Text>
      {list.map(a => (
        <Card key={a.id}>
          <Text style={{ fontWeight: '700', color: C.ink }}>{a.date} {a.time} · {a.status.replace('_', ' ')}</Text>
          <Text style={{ color: C.mut }}>{a.mode === 'ONLINE' ? 'Online visit' : 'In person'}</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>
            {a.status === 'BOOKED' && a.mode === 'IN_PERSON' && <Btn label="I am here" onPress={() => act(async () => `Your number: ${(await checkIn(a.id)).ticket.ticketNo}`)} />}
            {a.status === 'BOOKED' && a.mode === 'ONLINE' && <Btn label="Join video" onPress={() => act(async () => { const r = await joinOnline(a.id); if (r.admitted && r.url) { await Linking.openURL(r.url); return; } return 'You are in the waiting room. The doctor will let you in.'; })} />}
            {(a.status === 'BOOKED' || a.status === 'PENDING_PAYMENT') && <Btn kind="sec" label="Cancel" onPress={() => act(async () => (await cancelAppt(a.id)).lateCancel ? 'Cancelled (late: fee not refunded).' : 'Cancelled.')} />}
          </View>
        </Card>
      ))}
    </ScrollView>
  );
}
