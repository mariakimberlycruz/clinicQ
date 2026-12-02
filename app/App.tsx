import React, { useState } from 'react';
import { SafeAreaView, View, Text } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import PatientScreen from './src/PatientScreen';
import StaffScreen from './src/StaffScreen';
import { Chip } from './src/ui';
import AuthScreen from './src/AuthScreen';
import AppointmentsScreen from './src/AppointmentsScreen';
import RecordsScreen from './src/RecordsScreen';
import { User, setToken } from './src/api2';
import { C } from './src/theme';

// One app: walk-in queue works without signing in; appointments and records need a patient login; staff sign in with email.
export default function App() {
  const [mode, setMode] = useState<'queue' | 'visits' | 'records' | 'staff'>('queue');
  const [user, setUser] = useState<User | null>(null);
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: C.bg }}>
      <StatusBar style="dark" />
      <View style={{ flexDirection: 'row', padding: 8, alignItems: 'center' }}>
        <Text style={{ fontWeight: '800', fontSize: 18, color: C.pri, marginHorizontal: 8 }}>ClinicQ</Text>
        <Chip label="Queue" active={mode === 'queue'} onPress={() => setMode('queue')} />
        <Chip label="Visits" active={mode === 'visits'} onPress={() => setMode('visits')} />
        <Chip label="Records" active={mode === 'records'} onPress={() => setMode('records')} />
        <Chip label="Staff" active={mode === 'staff'} onPress={() => setMode('staff')} />
        {user && <Chip label="Sign out" onPress={() => { setToken(null); setUser(null); }} />}
      </View>
      {mode === 'queue' ? <PatientScreen /> : mode === 'staff' ? <StaffScreen /> : !user ? <AuthScreen onDone={setUser} /> : mode === 'visits' ? <AppointmentsScreen /> : <RecordsScreen />}
    </SafeAreaView>
  );
}
