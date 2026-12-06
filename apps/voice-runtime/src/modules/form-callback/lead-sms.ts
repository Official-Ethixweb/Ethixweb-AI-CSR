export interface Lead {
  name: string;
  phone: string;
  problem: string;
  address: string;
  /** What happened on Grace's call, e.g. "Grace spoke to them." */
  outcome: string;
  /** They phoned the office line, instead of sending the website form. */
  phonedIn?: boolean;
}

const TITLE = "All Phase website lead";
const PHONE_TITLE = "All Phase phone lead";
const QUESTION = "Called and booking done? Reply YES or NO";

export const ALREADY_BOOKED_REPLY = "Already booked, nothing to do. Thank you!";
export const NO_LEAD_REPLY = "No lead found.";
export const HELP_REPLY = "Booking done? Please reply YES or NO.";

export function renderLeadSms(lead: Lead): string {
  return [
    lead.phonedIn ? PHONE_TITLE : TITLE,
    `${lead.name || "Name not given"}, ${displayPhone(lead.phone)}`,
    lead.problem,
    lead.address,
    lead.outcome,
    QUESTION,
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * The last lead texted to one team member, worked out from the texts we sent
 * them (newest first). Nothing has to be stored, so a server restart can never
 * lose track of a lead. `booked` is true once anyone on the team said YES: they
 * all get a bookedSms then. Only the last lead counts, so a second person's
 * late YES can never close an older, unrelated lead.
 */
export function latestLead(sentTexts: string[]): { details: string[]; booked: boolean } | null {
  const bookedSince = new Set<string>();
  for (const text of sentTexts) {
    const lines = text.split("\n");
    if ((lines[0] === TITLE || lines[0] === PHONE_TITLE) && lines.at(-1) === QUESTION) {
      const details = lines.slice(1, -1);
      return { details, booked: bookedSince.has(bookedTitle(details)) };
    }
    bookedSince.add(lines[0] ?? "");
  }
  return null;
}

/** Sent to the whole team after the first YES. Ends the loop. */
export function bookedSms(details: string[], toWhoReplied: boolean): string {
  return `${bookedTitle(details)}\n${toWhoReplied ? "Great, thank you!" : "No need to call or reply."}`;
}

/** The answer to a NO. */
export function pleaseCallSms(details: string[]): string {
  return ["Please call them:", ...details, "Reply YES when booked."].join("\n");
}

/** A customer asked for a person, or reached no one at all, and nobody on the team picked up. */
export function missedTransferSms(customerPhone: string): string {
  return `Nobody picked up a customer call. Please call them now: ${displayPhone(customerPhone) || "number hidden"}`;
}

function bookedTitle(details: string[]): string {
  return `Booked: ${details[0] ?? ""}`;
}

export function readReply(text: string): "yes" | "no" | "other" {
  const reply = text.trim().toLowerCase();
  if (/^(y|yes|yeah|yep|yup|done)\b/.test(reply)) {
    return /\bnot\b|n't\b/.test(reply) ? "no" : "yes";
  }
  return /^(n|no|nope|not)\b/.test(reply) ? "no" : "other";
}

function displayPhone(e164: string): string {
  const us = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return us ? `(${us[1]}) ${us[2]}-${us[3]}` : e164;
}
