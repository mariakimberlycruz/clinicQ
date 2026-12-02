import React, { useEffect, useState } from 'react';
import { ScrollView, Text, TextInput } from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import { Btn, Card, Chip } from './ui';
import { C } from './theme';
import { Doc, Provider, UploadFile, claim, myRecords, providers, sendUpload } from './api2';

export default function RecordsScreen() {
  const [docs, setDocs] = useState<Doc[]>([]); const [wait, setWait] = useState(0); const [code, setCode] = useState(''); const [msg, setMsg] = useState('');
  const [pv, setPv] = useState<Provider[]>([]); const [to, setTo] = useState<Provider | null>(null); const [note, setNote] = useState(''); const [files, setFiles] = useState<UploadFile[]>([]);
  const load = () => myRecords().then(r => { setDocs(r.documents); setWait(r.awaitingDoctor); }).catch(e => setMsg(e.message));
  useEffect(() => { load(); providers().then(p => { setPv(p); setTo(p[0] ?? null); }).catch(() => undefined); }, []);
  const pick = async () => {
    const r = await DocumentPicker.getDocumentAsync({ type: ['application/pdf', 'image/jpeg', 'image/png'], multiple: true, copyToCacheDirectory: true });
    if (r.canceled) return;
    const out: UploadFile[] = [];
    for (const a of r.assets) out.push({ name: a.name, mime: a.mimeType ?? 'application/pdf', dataBase64: await FileSystem.readAsStringAsync(a.uri, { encoding: FileSystem.EncodingType.Base64 }) });
    setFiles(out.slice(0, 10));
  };
  const input = { borderWidth: 1, borderColor: C.line, borderRadius: 10, padding: 12, backgroundColor: '#fff', marginVertical: 4 } as const;
  return (
    <ScrollView contentContainerStyle={{ padding: 12 }}>
      <Card>
        <Text style={{ fontWeight: '800', color: C.ink, fontSize: 18 }}>My records</Text>
        {docs.map(d => <Text key={d.id} style={{ color: C.ink, marginVertical: 3 }}>{d.title} · {d.createdAt.slice(0, 10)}</Text>)}
        {!docs.length && <Text style={{ color: C.mut }}>Nothing yet.</Text>}
        {wait > 0 && <Text style={{ color: C.mut }}>{wait} document(s) waiting for your doctor to release.</Text>}
      </Card>
      <Card>
        <Text style={{ fontWeight: '700', color: C.ink }}>Link an old record</Text>
        <TextInput style={input} value={code} onChangeText={setCode} placeholder="Claim code from the clinic" accessibilityLabel="Claim code" />
        <Btn label="Link" onPress={() => claim(code).then(() => { setMsg('Linked.'); load(); }).catch(e => setMsg(e.message))} />
      </Card>
      <Card>
        <Text style={{ fontWeight: '700', color: C.ink }}>Send files to a doctor</Text>
        {pv.map(p => <Chip key={p.id} label={p.name} active={to?.id === p.id} onPress={() => setTo(p)} />)}
        <Btn kind="sec" label={files.length ? `${files.length} file(s) chosen` : 'Choose PDF or photos'} onPress={pick} />
        <TextInput style={input} value={note} onChangeText={setNote} placeholder="Note (optional)" accessibilityLabel="Note" />
        <Btn disabled={!to || !files.length} label="Send" onPress={() => to && sendUpload(to.id, note, files).then(() => { setMsg('Sent. The doctor will review them.'); setFiles([]); }).catch(e => setMsg(e.message))} />
      </Card>
      {!!msg && <Text accessibilityLiveRegion="polite" style={{ color: C.mut, margin: 8 }}>{msg}</Text>}
    </ScrollView>
  );
}
