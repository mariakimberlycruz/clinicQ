import React, { useEffect, useState } from 'react';
import { ScrollView, Text, TextInput, View } from 'react-native';
import { Btn, Card, Chip } from './ui';
import { C } from './theme';
import { Board, staffAction, watchBoard } from './api';

/** Staff: choose a room, call next / recall / start / complete / no-show. */
export default function StaffScreen() {
  const [board, setBoard] = useState<Board | null>(null);
  const [roomId, setRoomId] = useState<number | null>(null);
  const [token, setToken] = useState('dev-staff');
  const [msg, setMsg] = useState('');
  useEffect(() => watchBoard(b => { setBoard(b); setRoomId(r => r ?? b.rooms[0]?.id ?? null); }), []);
  if (!board || roomId == null) return <Text style={{ padding: 24 }}>Loading…</Text>;
  const room = board.rooms.find(r => r.id === roomId)!; const cur = room.current;
  const act = async (a: Parameters<typeof staffAction>[1]) => {
    setMsg(''); try { const r = await staffAction(roomId, a, token); if (r === null) setMsg('Nobody is waiting.'); } catch (e: any) { setMsg(e.message); }
  };
  const mine = board.waiting.filter(s => room.serves.includes(s.serviceId)).flatMap(s => s.tickets);
  return (
    <ScrollView contentContainerStyle={{ padding: 16 }}>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{board.rooms.map(r => <Chip key={r.id} label={r.name} active={r.id === roomId} onPress={() => setRoomId(r.id)} />)}</View>
      <Card style={{ alignItems: 'center' }}>
        <Text style={{ fontSize: 52, fontWeight: '800', color: C.pri }}>{cur ? cur.ticketNo : '—'}</Text>
        <Text style={{ color: C.mut }}>{cur ? cur.status.toLowerCase() : room.status.toLowerCase()}</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', marginTop: 8 }}>
          <Btn label="Call next" onPress={() => act('call-next')} disabled={!!cur} />
          <Btn kind="sec" label="Recall" onPress={() => act('recall')} disabled={!cur} />
          <Btn kind="sec" label="Start" onPress={() => act('start')} disabled={!cur || cur.status !== 'CALLED'} />
          <Btn kind="sec" label="Complete" onPress={() => act('complete')} disabled={!cur} />
          <Btn kind="bad" label="No-show" onPress={() => act('no-show')} disabled={!cur || cur.status !== 'CALLED'} />
        </View>
        {!!msg && <Text style={{ color: C.bad }}>{msg}</Text>}
      </Card>
      <Card><Text style={{ fontWeight: '700', color: C.ink }}>Waiting ({mine.length})</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap' }}>{mine.map(t => <Text key={t.id} style={{ margin: 4, padding: 6, borderRadius: 999, backgroundColor: t.priorityClass !== 'NONE' ? '#f6dc9a' : C.pri2, fontWeight: '700' }}>{t.ticketNo}</Text>)}</View></Card>
      <Text style={{ color: C.mut }}>Dev staff token</Text>
      <TextInput value={token} onChangeText={setToken} autoCapitalize="none" style={{ borderWidth: 1, borderColor: C.line, borderRadius: 10, padding: 10, backgroundColor: '#fff' }} />
    </ScrollView>
  );
}
