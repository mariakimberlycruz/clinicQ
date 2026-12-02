// Release 2/3 API client: login, appointments, records, uploads. Same REST contract as the dev server.
import { API, session } from './api';

export const setToken = (t: string | null) => { session.token = t; };
export const getToken = () => session.token;

async function req<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(API + path, { method, headers: { 'content-type': 'application/json', ...(session.token ? { authorization: `Bearer ${session.token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = res.status === 204 ? null : await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((j as { error?: string } | null)?.error ?? `Request failed (${res.status})`);
  return j as T;
}
export type User = { id: string; name: string; role: string };
export type Provider = { id: string; name: string; specialty: string; clinicIds: string[] };
export type Slot = { time: string; available: boolean };
export type Appt = { id: string; date: string; time: string; status: string; mode: 'IN_PERSON' | 'ONLINE' };
export type Doc = { id: string; title: string; createdAt: string };
export type UploadFile = { name: string; mime: string; dataBase64: string };

export const requestOtp = (mobile: string) => req<{ devCode?: string }>('POST', '/api/auth/otp/request', { mobile });
export const verifyOtp = (b: { mobile: string; code: string; name?: string; birthdate?: string; lastName?: string }) => req<{ token: string; user: User; linked?: { linked: number } }>('POST', '/api/auth/otp/verify', b);
export const staffLogin = (email: string, password: string) => req<{ token: string; user: User }>('POST', '/api/auth/login', { email, password });
export const providers = () => req<{ providers: Provider[] }>('GET', '/api/providers').then(r => r.providers);
export const slots = (providerId: string, clinicId: string, date: string) => req<{ slots: Slot[] }>('GET', `/api/providers/${providerId}/slots?clinicId=${clinicId}&date=${date}`).then(r => r.slots);
export const book = (b: { providerId: string; clinicId: string; date: string; time: string; mode: string }) => req<Appt & { status: string }>('POST', '/api/appointments', b);
export const myAppointments = () => req<{ appointments: Appt[] }>('GET', '/api/me/appointments').then(r => r.appointments);
export const checkIn = (id: string) => req<{ ticket: { ticketNo: string } }>('POST', `/api/appointments/${id}/checkin`, {});
export const cancelAppt = (id: string) => req<{ lateCancel?: boolean }>('POST', `/api/appointments/${id}/cancel`, {});
export const joinOnline = (id: string) => req<{ admitted: boolean; url?: string }>('POST', `/api/online/appointments/${id}/join`, {});
export const checkout = (appointmentId: string) => req<{ url: string; amount: number }>('POST', '/api/online/checkout', { appointmentId });
export const myRecords = () => req<{ documents: Doc[]; awaitingDoctor: number }>('GET', '/api/me/records');
export const claim = (code: string) => req<unknown>('POST', '/api/me/claim', { code });
export const sendUpload = (providerId: string, note: string, files: UploadFile[]) => req<unknown>('POST', '/api/me/uploads', { providerId, note, files });
