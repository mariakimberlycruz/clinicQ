// API client. EXPO_PUBLIC_API_URL points at the dev server (http://<your-pc-ip>:3000) or the ASP.NET API.
export const API = process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000';

export const session: { token: string | null } = { token: null };

export type Ticket = { id: number; ticketNo: string; status: string; priorityClass: string; servicePoint?: string | null; position?: number; etaMinutes?: number; rule?: string };
export type Room = { id: number; name: string; status: string; serves: number[]; current: Ticket | null };
export type Board = { rooms: Room[]; waiting: { serviceId: number; service: string; tickets: Ticket[] }[] };
export type Config = { branch: { name: string }; services: { id: number; name: string }[]; priorityClasses: Record<string, { label: string }> };

async function call<T>(path: string, init?: RequestInit, staffToken?: string): Promise<T | null> {
  const res = await fetch(API + path, { ...init, headers: { 'content-type': 'application/json', ...(session.token ? { authorization: `Bearer ${session.token}` } : staffToken ? { 'x-staff-token': staffToken } : {}) } });
  if (res.status === 204) return null;
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body as T;
}
export const getConfig = () => call<Config>('/api/config') as Promise<Config>;
export const getBoard = () => call<Board>('/api/board') as Promise<Board>;
export const getTicket = (id: number) => call<Ticket>(`/api/tickets/${id}`) as Promise<Ticket>;
export const issueTicket = (serviceId: number, priorityClass: string) =>
  call<Ticket>('/api/tickets', { method: 'POST', body: JSON.stringify({ serviceId, priorityClass, channel: 'APP' }) }) as Promise<Ticket>;
export const cancelTicket = (id: number) => call<Ticket>(`/api/tickets/${id}/cancel`, { method: 'POST', body: '{}' });
export const staffAction = (roomId: number, action: 'call-next' | 'recall' | 'start' | 'complete' | 'no-show', token: string) =>
  call<Ticket>(`/api/servicepoints/${roomId}/${action}`, { method: 'POST', body: '{}' }, token);

/** Polls the board every 2s (works everywhere, incl. RN). The TV board uses SSE; the app can switch to it later. */
export function watchBoard(cb: (b: Board) => void, ms = 2000) {
  let stop = false;
  const tick = async () => { try { cb(await getBoard()); } catch { /* offline: keep last state */ } if (!stop) setTimeout(tick, ms); };
  tick();
  return () => { stop = true; };
}
