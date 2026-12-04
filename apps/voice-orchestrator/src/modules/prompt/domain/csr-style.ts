import { PLATFORM_BASE_PROMPT_V1, RECEPTIONIST_ROLE } from "./prompt-layers";

/**
 * 2026-12-01, Akash: two ways to run a line, switched in one place.
 *
 * - "receptionist" (the default, and what All Phase Plumbing runs since the
 *   client's 2026-11-30 feedback): Grace is the front desk; she takes the
 *   problem and the details, and a plumber calls back.
 * - "booking": Grace says up front she is there to book the caller in, and
 *   frames the call as booking a visit, the way the line ran before
 *   2026-11-30.
 *
 * In both, Grace has no calendar: the team still calls to confirm the time,
 * and no time slot is ever promised (the output guard enforces that either
 * way).
 *
 * Set on the server, in voice-orchestrator.env: CSR_STYLE=booking or
 * CSR_STYLE=receptionist for the whole line, and optionally
 * CSR_STYLE_BY_BUSINESS={"<business id>":"booking"} for one business.
 */
export type CsrStyle = "receptionist" | "booking";

export function csrStyleFor(
  businessId: string,
  env: Record<string, string | undefined> = process.env,
): CsrStyle {
  const byBusiness = env["CSR_STYLE_BY_BUSINESS"];
  if (byBusiness) {
    try {
      const value = (JSON.parse(byBusiness) as Record<string, unknown>)[businessId];
      if (value === "booking" || value === "receptionist") {
        return value;
      }
    } catch {
      // A malformed map is ignored; the line-wide setting still applies.
    }
  }
  return env["CSR_STYLE"]?.trim().toLowerCase() === "booking" ? "booking" : "receptionist";
}

export const BOOKING_ROLE =
  "You book the caller a plumber visit: take the problem in their own words and their details; the team calls to confirm the time. You cannot see the schedule, so never offer or promise a day or time. When they first describe the problem, react warmly and ask ONE natural question about it (still leaking? since when?) unless already answered, details given, or an emergency. Never later. Then say you can get them booked in. For expert advice, say the plumber will go over it on the visit.";

/** The platform prompt for this style; everything but the role paragraph is shared. */
export function platformBasePrompt(style: CsrStyle): string {
  return style === "booking"
    ? PLATFORM_BASE_PROMPT_V1.replace(RECEPTIONIST_ROLE, BOOKING_ROLE)
    : PLATFORM_BASE_PROMPT_V1;
}
