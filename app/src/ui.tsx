import React from 'react';
import { Pressable, Text, View, StyleSheet, ViewStyle } from 'react-native';
import { C } from './theme';

export function Btn({ label, onPress, kind = 'pri', disabled }: { label: string; onPress: () => void; kind?: 'pri' | 'sec' | 'bad'; disabled?: boolean }) {
  const bg = kind === 'pri' ? C.pri : kind === 'bad' ? C.bad : C.pri2; const fg = kind === 'sec' ? C.pri : '#fff';
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [s.btn, { backgroundColor: bg, opacity: disabled ? 0.45 : pressed ? 0.85 : 1 }]}>
      <Text style={{ color: fg, fontWeight: '700', fontSize: 16 }}>{label}</Text>
    </Pressable>
  );
}
export const Card = ({ children, style }: { children: React.ReactNode; style?: ViewStyle }) => <View style={[s.card, style]}>{children}</View>;
export const Chip = ({ label, active, onPress }: { label: string; active?: boolean; onPress: () => void }) => (
  <Pressable accessibilityRole="button" accessibilityState={{ selected: !!active }} onPress={onPress} style={[s.chip, active && { backgroundColor: C.pri }]}>
    <Text style={{ color: active ? '#fff' : C.pri, fontWeight: '600' }}>{label}</Text>
  </Pressable>
);
const s = StyleSheet.create({
  btn: { minHeight: 48, paddingHorizontal: 18, borderRadius: 12, alignItems: 'center', justifyContent: 'center', margin: 4 },
  card: { backgroundColor: C.card, borderColor: C.line, borderWidth: 1, borderRadius: 16, padding: 16, marginVertical: 8 },
  chip: { backgroundColor: C.pri2, paddingVertical: 10, paddingHorizontal: 14, borderRadius: 999, margin: 4, minHeight: 44, justifyContent: 'center' },
});
