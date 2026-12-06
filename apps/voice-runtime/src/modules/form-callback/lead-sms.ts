export interface Lead {
  name: string;
  phone: string;
  problem: string;
  address: string;
  /** What happened on Grace's call, e.g. "Grace spoke to them." */
  outcome: string;
}

const TITLE = "All Phase website lead";
const QUESTION = "Called and booking done? Reply YES or NO";

export const YES_REPLY = "Great, thank you!";
export const HELP_REPLY = "Booking done? Please reply YES or NO.";

export function renderLeadSms(lead: Lead): string {
  return [
    TITLE,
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
 * The answer to a NO. The client's details are read back out of the lead text
 * itself (fetched from Twilio), so nothing has to be stored and a server
 * restart can never lose track of a lead. Null when the text is not a lead.
 */
export function pleaseCallSms(leadSms: string): string | null {
  const lines = leadSms.split("\n");
  if (lines[0] !== TITLE || lines.at(-1) !== QUESTION) {
    return null;
  }
  return ["Please call them:", ...lines.slice(1, -1)].join("\n");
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
