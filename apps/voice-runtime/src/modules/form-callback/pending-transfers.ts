/**
 * A transfer leaves Vapi as a call from Grace's number to our own office
 * line, so that this server, not Vapi, rings the team: on 2026-12-07 Vapi
 * left a caller on hold for good when the number it dialled failed. This
 * remembers who is on their way. There is one voice-runtime process; if a
 * restart forgets someone, the office line simply answers them again.
 */
const EXPIRES_MS = 60_000;
let pending: Array<{ customerPhone: string; at: number }> = [];

export function expectTransfer(customerPhone: string): void {
  pending.push({ customerPhone, at: Date.now() });
}

/** The customer behind a call from Grace's number, or null when it is not a transfer. */
export function takeTransfer(from: string | undefined): string | null {
  pending = pending.filter(({ at }) => Date.now() - at < EXPIRES_MS);
  if (!from || from !== process.env["VAPI_INBOUND_NUMBER"]) {
    return null;
  }
  return pending.shift()?.customerPhone ?? null;
}

/** Where Twilio asks whom to ring next. The first try is 0. */
export function ringTeamUrl(attempt: number, customerPhone: string): string {
  const baseUrl = (process.env["PUBLIC_BASE_URL"] ?? "").replace(/\/+$/, "");
  const query = new URLSearchParams({ attempt: String(attempt), phone: customerPhone });
  return `${baseUrl}/webhooks/twilio/ring-team?${query.toString()}`;
}
