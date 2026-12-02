import React, { useState } from 'react';
import { Text, TextInput, View } from 'react-native';
import { Btn, Card, Chip } from './ui';
import { C } from './theme';
import { requestOtp, setToken, staffLogin, verifyOtp, User } from './api2';

/** Sign in: patients use mobile + one-time code; staff use email + password. */
export default function AuthScreen({ onDone }: { onDone: (u: User) => void }) {
  const [kind, setKind] = useState<'patient' | 'staff'>('patient');
  const [mobile, setMobile] = useState(''); const [code, setCode] = useState(''); const [step, setStep] = useState(1);
  const [name, setName] = useState(''); const [last, setLast] = useState(''); const [bd, setBd] = useState('');
  const [email, setEmail] = useState(''); const [pw, setPw] = useState('');
  const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false);
  const run = async (f: () => Promise<void>) => { setBusy(true); setMsg(''); try { await f(); } catch (e) { setMsg((e as Error).message); } setBusy(false); };
  const input = { borderWidth: 1, borderColor: C.line, borderRadius: 10, padding: 12, fontSize: 16, backgroundColor: '#fff', marginVertical: 4 } as const;
  return (
    <View style={{ padding: 12 }}>
      <View style={{ flexDirection: 'row' }}><Chip label="Patient" active={kind === 'patient'} onPress={() => setKind('patient')} /><Chip label="Staff" active={kind === 'staff'} onPress={() => setKind('staff')} /></View>
      <Card>
        {kind === 'patient' ? (<>
          <Text style={{ fontWeight: '700', color: C.ink }}>Mobile number</Text>
          <TextInput style={input} value={mobile} onChangeText={setMobile} keyboardType="phone-pad" placeholder="0917 123 4567" accessibilityLabel="Mobile number" />
          {step === 2 && (<>
            <Text style={{ fontWeight: '700', color: C.ink }}>6-digit code</Text>
            <TextInput style={input} value={code} onChangeText={setCode} keyboardType="number-pad" accessibilityLabel="Code" />
            <Text style={{ color: C.mut }}>New here? Add these so we can find your past clinic records.</Text>
            <TextInput style={input} value={name} onChangeText={setName} placeholder="Your name" accessibilityLabel="Name" />
            <TextInput style={input} value={last} onChangeText={setLast} placeholder="Last name" accessibilityLabel="Last name" />
            <TextInput style={input} value={bd} onChangeText={setBd} placeholder="Birthdate YYYY-MM-DD" accessibilityLabel="Birthdate" />
          </>)}
          <Btn disabled={busy} label={step === 1 ? 'Send code' : 'Verify'} onPress={() => run(async () => {
            if (step === 1) { const r = await requestOtp(mobile); setStep(2); setMsg(r.devCode ? `Test mode: your code is ${r.devCode}` : 'We sent you a code by SMS.'); }
            else { const r = await verifyOtp({ mobile, code, name: name || undefined, lastName: last || undefined, birthdate: bd || undefined }); setToken(r.token); onDone(r.user); }
          })} />
        </>) : (<>
          <TextInput style={input} value={email} onChangeText={setEmail} autoCapitalize="none" keyboardType="email-address" placeholder="Email" accessibilityLabel="Email" />
          <TextInput style={input} value={pw} onChangeText={setPw} secureTextEntry placeholder="Password" accessibilityLabel="Password" />
          <Btn disabled={busy} label="Sign in" onPress={() => run(async () => { const r = await staffLogin(email, pw); setToken(r.token); onDone(r.user); })} />
        </>)}
        {!!msg && <Text accessibilityLiveRegion="polite" style={{ color: msg.startsWith('Test') || msg.startsWith('We sent') ? C.ok : C.bad, marginTop: 6 }}>{msg}</Text>}
      </Card>
    </View>
  );
}
