import { callsBackLater } from "./calls-back-later";
import { extractStreet } from "./address-check";
import { buildCallNotes, withoutAccents } from "./call-notes";
import { collapseSpokenDigits } from "./service-area";

/**
 * Client feedback: requests were submitted without a clear name and address
 * confirmation. The tool description used to tell the model to save with
 * whatever it had, and createCustomer is the only place an address can be
 * stored, so an early save meant the address was lost for good. This is the
 * deterministic gate: a customer is only created once the caller has given a
 * street address, with three escape hatches so nobody is ever stuck:
 * a real emergency (speed wins), a caller who declined to give one, and a
 * caller who was asked twice already.
 */

// `overflow` added 2026-10-22, from a tester's own words: "I mentioned that
// there's an active overflow still and asked that can someone come today but
// it just gives a generic response". Every other list in the codebase that
// decides urgency already carries it (looksEmergencyAdjacent's own triggers,
// the prompt's active-problem rule); this one did not, so an active overflow
// was the one phrasing that did NOT relax the save gate for speed.
const HARD_EMERGENCY =
  /\b(burst|flood(?:ing|ed)?|overflow(?:s|ed|ing)?|gas leak|smell(?:s)? (?:like )?gas|gas smell|sewage|sewer back|no water|water everywhere|pouring|gushing|spraying|burning smell|smell(?:s|ing)? (?:something )?(?:like )?(?:it'?s )?burning|electrical smell|smoke coming|sparking)\b/i;
const DECLINED_ADDRESS =
  /\b(don'?t|do not|won'?t|rather not|prefer not|not comfortable|no need|skip)\b.{0,40}\b(address|give|say|share|location)\b|\bno address\b/i;
const ASKED_FOR_ADDRESS =
  /\baddress\b[^?]*\?|what street|house number|where (are you|is it) located/i;

/** True when the caller described a clear emergency, where speed beats a complete record. */
export function isHardEmergency(callerTexts: readonly string[]): boolean {
  return callerTexts.some((text) => HARD_EMERGENCY.test(text));
}

export const LEAD_NEEDS_CUSTOMER_DETAILS_ERROR = {
  error: "customer_details_not_saved",
  detail:
    "Not saved yet. The record on file for this number has no real name or service address. First get the caller's name, the street address and the callback number, then call createCustomer (it updates the existing record), then createLead. Everything the caller already told you is still valid: do not ask for it again.",
} as const;

/**
 * 2026-10-26, the client's test scripts on the production model: every
 * createCustomer had been refused for a readback, and the model then called
 * createLead alone with a customer_id it made up, and told the caller
 * "You're all set". A lead belongs to a customer saved or matched on this
 * call, or it is not saved.
 */
export const CUSTOMER_NOT_SAVED_ERROR = {
  error: "customer_not_saved",
  detail:
    "Not saved yet. Call createCustomer first with the caller's confirmed name, street address and callback number, then createLead with the customer_id it returns. Do not tell the caller anything is saved. Everything the caller already told you is still valid: do not ask for it again.",
} as const;

export const ADDRESS_NEEDED_ERROR = {
  error: "address_needed",
  detail:
    "Do not save yet. You do not have the caller's street address (house number and street name). Ask for it in one short question and read it back. Then save it, passing the address in this same call. Everything else the caller already gave you is still valid: do not ask for it again.",
} as const;

export const ADDRESS_NOT_PASSED_ERROR = {
  error: "address_not_passed",
  detail:
    "The caller already gave a street address. Call this again and include it in the address field (street, city, state, zip). It cannot be added later. Do not ask the caller for it again.",
} as const;

export const ADDRESS_NOT_READ_BACK_ERROR = {
  error: "address_not_confirmed",
  detail:
    "Do not save yet. You have the caller's address but have not read it back to them. Read the full address back once (house number, street, city, ZIP) and ask if it is right. Then call this again with the same address. Everything else the caller already gave you is still valid: do not ask for it again.",
} as const;

/**
 * 2026-10-22 tester call: "I didn't give any issue or problem at all, it
 * just took the name and address and said you are all set, without even
 * asking the problem."
 *
 * Every other part of a complete request had a deterministic gate; the
 * reason for the call had none. `problem_summary` is a required tool
 * argument, so the model can and did satisfy it with something it was
 * never told, and a lead with an invented problem is worse than no lead:
 * the team dispatches on it.
 *
 * Deliberately LIBERAL — anything that reads as a reason to call a plumber
 * counts, including a complaint or an appointment change, which are real
 * call reasons with no fixture in them. A false "described" costs nothing
 * (the gate simply does not fire); a false "not described" would block an
 * honest save, which is the regression this must not cause. The escape
 * hatches below exist for the same reason.
 */
export const PROBLEM_WORDS =
  /\b(leak(s|ed|ing|age)?|corrod(e|ed|ing|es)|corrosion|galvani[sz]ed|copper|pex|fitting|adapter|clog(s|ged|ging)?|block(ed|age)|back(ed|ing)? up|backup|overflow(s|ed|ing)?|burst|broke(n)?|crack(s|ed)?|drip(s|ping)?|running|won'?t (drain|flush|stop|turn|work|shut)|no (hot )?water|low (water )?pressure|flood(s|ed|ing)?|smell(s|ing)?|stuck|jam(med)?|noise|not working|stopped working|replace(d|ment)?|install(ed|ation)?|repair(s|ed)?|fix(ed|ing)?|service|maintenance|inspect(ion)?|estimate|quote|re-?pipe|snake|pump out)\b|\b(water heater|hot water|pipe|pipes|plumbing|drain|toilet|sink|faucet|tap|shower|bathtub|tub|disposal|garbage disposal|sewer|sewage|septic|valve|spigot|hose bib|sprinkler|boiler|radiator|softener|sump|main line|gas line|washer|dishwasher)\b|\b(problem|issue|trouble|emergency|something('s| is)? wrong|need (some )?help|help with)\b|\b(appointment|reschedul(e|ing)|cancel(led|lation)?|missed|no.?show|complain(t|ing)?|came out|technician came)\b|\b(showed up|show up|didn'?t show|never (came|showed)|(nobody|no one) (came|showed|called)|stood (me )?up|was scheduled|had (a|an) (technician|tech|plumber|appointment))\b/i;

export const PROBLEM_ASKED =
  /\bwhat'?s (going on|the (problem|issue|trouble)|happening)\b|\bwhat (can|may) i help\b|\bhow can i help\b|\bwhat happened\b|\bgoing on with\b|\bwhat seems to be\b|\bwhat kind of (problem|issue|trouble)\b|\btell me (what|about)\b|\bwhat (are|is) you (calling|needing)\b|\bwhat do you need\b/i;

const DECLINED_PROBLEM =
  /\b(don'?t know|not sure|no idea|can'?t say|rather not|just (want|need) (someone|a) (to come|call|quote|estimate)|just calling (about|for))\b/i;

/** True when the caller has said anything that reads as a reason for the call. */
export function problemDescribed(callerTexts: readonly string[]): boolean {
  return callerTexts.some((text) => PROBLEM_WORDS.test(text));
}

export const PROBLEM_NEEDED_ERROR = {
  error: "problem_not_described",
  detail:
    "Do not save yet. The caller has not told you what is wrong, and problem_summary must be their words, never your own. Ask once, in one short question, what is going on. Everything else they already gave you (name, address, number) is still valid: do not ask for any of it again.",
} as const;

/**
 * The error to hand back when a lead is being saved with no reason for the
 * call, or null when the save may go ahead. Escape hatches, in order: a
 * clear emergency (speed wins, same rule as the address gate), a caller who
 * cannot or will not say, and a caller who has already been asked twice.
 */
export function leadProblemBlockedReason(args: {
  callerTexts: readonly string[];
  agentTexts: readonly string[];
}) {
  if (problemDescribed(args.callerTexts)) {
    return null;
  }
  if (isHardEmergency(args.callerTexts)) {
    return null;
  }
  if (args.callerTexts.some((text) => DECLINED_PROBLEM.test(text))) {
    return null;
  }
  if (args.agentTexts.filter((text) => PROBLEM_ASKED.test(text)).length >= 2) {
    return null;
  }
  return PROBLEM_NEEDED_ERROR;
}

export const NUMBER_ASKED =
  /\b(best number|number (to|we can|i can) (reach|call)|reach you (at|on)|call you (at|on|back)|(right|correct|best|good|usable) number|call ?back number|contact number|phone number|number (you'?re|you are) calling from|number on (this|the) (call|line)|this number|(best|good|right) one to (reach|call) you|number (we'?re|we are|you'?re|you are) (talking|speaking) on|number (you|they) called (from|on)|(best|good|right) way to (reach|contact|call) you|different number|number (you'?d|you would|i should|we should) (like me to )?use)\b/i;

export const PHONE_NOT_CONFIRMED_ERROR = {
  error: "callback_number_not_confirmed",
  detail:
    "Do not save yet. You have not confirmed the callback number. Ask once whether the number they are calling from is the best one to reach them, reading it back slowly, or take a different one. Then save it. Everything else the caller already gave you is still valid: do not ask for it again.",
} as const;

/** The last 10-digit US phone number the caller SAID (spoken digits included), or null. */
export function spokenPhoneDigits(callerTexts: readonly string[]): string | null {
  for (let i = callerTexts.length - 1; i >= 0; i -= 1) {
    const collapsed = collapseSpokenDigits(callerTexts[i] ?? "");
    // A US area code and exchange never start with 0 or 1. 2026-10-26, live
    // test: "plus one eight seven two seven eight four nine nine nine" (a
    // digit lost by speech recognition) was taken as 187-278-4999, and Grace
    // read back "1-8-7-2-7-8-4-9-9-9" as the caller's number.
    const matches = [
      ...collapsed.matchAll(
        // A whole number only, never ten digits out of a longer run.
        /(?<!\d)(?:\+?1[\s.-]*)?\(?([2-9]\d{2})\)?[\s.-]*([2-9]\d{2})[\s.-]*(\d{4})(?!\d)/g,
      ),
    ];
    for (const match of matches.reverse()) {
      if (SOMEONE_ELSES_NUMBER.test(collapsed.slice(0, match.index))) {
        continue;
      }
      return `${match[1]}${match[2]}${match[3]}`;
    }
  }
  return null;
}

/**
 * The client's Round 4 test script, a property manager: "the tenant ... his
 * number is 206-220-4471". Grace read the tenant's number back as the
 * caller's own callback number, and the save gate would have insisted on it.
 * A number introduced as someone else's is not the caller's.
 */
const SOMEONE_ELSES_NUMBER =
  /\b(?:(?:his|her|their|the tenant'?s|tenant'?s|my tenant'?s|the landlord'?s|my (?:wife|husband|son|daughter|mom|mother|dad|father|neighbou?r|partner)'?s)\s+(?:cell\s+|phone\s+|contact\s+)?number(?:\s+is)?|(?:reach|call|text)\s+(?:him|her|them)\s+(?:at|on))\s*$/i;

/**
 * `readBack`: Grace has already said the number. The client's Round 4 script
 * 10 in the QA suite: she read it back, the caller said yes, the save went
 * out with the caller ID, and "read it back to them" here made her ask a
 * second time instead of saving.
 */
export function phoneMismatchError(spoken: string, readBack = false) {
  return {
    error: "phone_differs_from_what_caller_said",
    detail: readBack
      ? `The caller gave the number ${spoken.slice(0, 3)}-${spoken.slice(3, 6)}-${spoken.slice(6)} and you already read it back. Save again now with exactly that number as the phone (E.164, +1${spoken}), not the caller ID. Do not read it back or ask about it again.`
      : `The caller gave the number ${spoken.slice(0, 3)}-${spoken.slice(3, 6)}-${spoken.slice(6)}. Use exactly that number as the phone (E.164, +1${spoken}), not the caller ID, and read it back to them. Do not ask for anything else again.`,
  } as const;
}

/** The agent's text carries these digits in order, however they were written ("2-0-6...", "206 555..."). */
function saysDigits(text: string, digits: string): boolean {
  return text
    .replace(/\boh\b/gi, "0")
    .replace(/\D/g, "")
    .includes(digits);
}

export function newNumberNotReadBackError(spoken: string) {
  return {
    error: "new_callback_number_not_read_back",
    detail: `Do not save yet. Read the number they just gave back to them, digit by digit, without the +1: ${spoken.split("").join("-")}, and ask if that is right. Then save it as the phone. Do not ask for anything else again.`,
  } as const;
}

interface Args {
  callerTexts: readonly string[];
  agentTexts: readonly string[];
  address: unknown;
  phone?: unknown;
  name?: unknown;
  /** Grace's replies before this turn; the name check needs a reply the caller could answer. */
  priorAgentTexts?: readonly string[];
}

const hasStreetArg = (address: unknown): boolean =>
  typeof address === "object" &&
  address !== null &&
  typeof (address as Record<string, unknown>)["street"] === "string" &&
  ((address as Record<string, unknown>)["street"] as string).trim().length > 0;

/** The error to hand back to the model, or null when saving may go ahead. */
export function saveBlockedReason(args: Args) {
  const addressProblem = addressBlockedReason(args);
  if (addressProblem) {
    return addressProblem;
  }
  const { callerTexts, agentTexts, phone } = args;
  // A number the caller actually gave always wins over caller ID, in an
  // emergency too: a wrong callback number is unrecoverable.
  const spoken = spokenPhoneDigits(callerTexts);
  if (spoken !== null && typeof phone === "string") {
    const passed = phone.replace(/\D/g, "").slice(-10);
    if (passed !== spoken) {
      return phoneMismatchError(
        spoken,
        agentTexts.some((text) => saysDigits(text, spoken)),
      );
    }
  }
  // QA 2026-10-23 (feedback-15): "please call me on 206 555 0147 instead",
  // and the request was saved and closed without the new number ever being
  // said back. A number the caller gives is read back before it is saved,
  // the same as the one on caller ID; a wrong one cannot be recovered.
  if (spoken !== null && !agentTexts.some((text) => saysDigits(text, spoken))) {
    return newNumberNotReadBackError(spoken);
  }
  if (callerTexts.some((text) => HARD_EMERGENCY.test(text))) {
    return null;
  }
  // A caller who will call back is reached on the number they are calling
  // from; they were not asked about it because the call ended early.
  if (
    spoken === null &&
    !agentTexts.some((text) => NUMBER_ASKED.test(text)) &&
    !callerTexts.some((text) => callsBackLater(text))
  ) {
    return PHONE_NOT_CONFIRMED_ERROR;
  }
  return nameBlockedReason(args);
}

export const NAME_NOT_READ_BACK_ERROR = {
  error: "name_not_read_back",
  detail:
    "Do not save yet. You have not read the caller's name back. In this reply, read back their name, spelling the first name letter by letter, and ask if that is right. Save once they confirm. Everything else the caller already gave you is still valid: do not ask for it again.",
} as const;

/**
 * 2026-10-23, Akash's test call: the name ("pigeon stink") was given, and in
 * the same turn the request was saved and closed with "You're all set,
 * Pigeon Stink". It was never spelled back: what testers reported as "Grace
 * assumes the spelling". Before a save, the first name has been spelled in
 * an earlier reply of Grace's, which the caller could answer, or by the
 * caller.
 */
function nameBlockedReason({ name, callerTexts, agentTexts, priorAgentTexts }: Args) {
  const given =
    typeof name === "object" && name !== null ? (name as Record<string, unknown>)["first"] : name;
  const full = typeof given === "string" ? given : "";
  const first = (full.trim().split(/\s+/)[0] ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (first.length < 2) {
    return null;
  }
  // "s i o b h a n, o k o n k w o" runs on into the last name.
  const spelled = (texts: readonly string[]) =>
    texts.some((text) => letterRuns(text).some((run) => run.startsWith(first)));
  if (spelled(priorAgentTexts ?? agentTexts) || spelled(callerTexts)) {
    return null;
  }
  return NAME_NOT_READ_BACK_ERROR;
}

/**
 * "Yash, Y-A-S-H" and "y a s h" both give "yash".
 * 2026-12-01 live call: "that's A-K-A-S-H" gave "sakash", the "s" of
 * "that's" taken as a letter, so the name never counted as read back and
 * the call-back save was refused five times. Contractions go first.
 */
function letterRuns(text: string): string[] {
  const plain = text.replace(/[a-z]+['’][a-z]+/gi, " ");
  return (plain.match(/\b[a-z](?:[\s,.-]+[a-z]\b)+/gi) ?? []).map((run) =>
    run.replace(/[^a-z]/gi, "").toLowerCase(),
  );
}

/**
 * 2026-10-14 tester call: "fifty three one two, one hundred fifty six drive
 * northeast" is not parsed as a street (only single spoken digits are
 * collapsed), so a confirmed address was refused as "address_needed" and
 * Grace asked the caller to confirm it a second time. An address Grace has
 * already read back to the caller, passed in the save, is accepted.
 */
function readBackByAgent(address: unknown, agentTexts: readonly string[]): boolean {
  if (!hasStreetArg(address)) {
    return false;
  }
  const street = (address as Record<string, string>)["street"] ?? "";
  const zip = (address as Record<string, unknown>)["zip"];
  return agentTexts.some((text) =>
    readsBackStreet(text, street, typeof zip === "string" ? zip : null),
  );
}

const STREET_DIRECTIONS = new Set([
  "n",
  "s",
  "e",
  "w",
  "ne",
  "nw",
  "se",
  "sw",
  "north",
  "south",
  "east",
  "west",
  "northeast",
  "northwest",
  "southeast",
  "southwest",
]);

/**
 * "1-8-oh-oh" (how Grace reads a house number aloud) as "1800". Anything
 * that is not a spoken house number comes back unchanged.
 */
export function withDigitHouseNumber(token: string): string {
  if (/^\d+$/.test(token) || !/^[a-z0-9]+(?:-[a-z0-9]+)+$/i.test(token)) {
    return token;
  }
  const collapsed = collapseSpokenDigits(token);
  return /^\d{1,6}$/.test(collapsed) ? collapsed : token;
}

/**
 * One reply of Grace's that reads the street back: the house number, and
 * with it the street's name or the ZIP.
 *
 * 2026-10-23, live call: "What's the street name for twelve fifteen?"
 * contains the house number and was counted as the address being read back,
 * so the request was saved without the address ever being confirmed. Echoing
 * the number while asking for the rest is not a readback.
 */
export function readsBackStreet(text: string, street: string, zip: string | null): boolean {
  const tokens = street.toLowerCase().split(/\s+/).filter(Boolean);
  // 2026-12-04, Akash's booking call: the model saved the street as it
  // reads it aloud, "1-8-oh-oh Pine Street". That house number was never
  // digits, so no readback counted, every save was refused as "not read
  // back", and Grace read the address to the caller four times after he
  // had said yes. The spoken form is the same house number.
  const house = withDigitHouseNumber(tokens[0] ?? "").match(/^\d{1,6}$/)?.[0];
  if (!house) {
    return false;
  }
  const digits = collapseSpokenDigits(text.toLowerCase()).replace(/[\s-]/g, "");
  if (!digits.includes(house)) {
    return false;
  }
  const name = tokens.slice(1).find((token) => token.length >= 3 && !STREET_DIRECTIONS.has(token));
  const ordinal = spokenOrdinal(tokens.slice(1));
  const saysName =
    (name !== undefined && text.toLowerCase().includes(name)) ||
    (ordinal !== null && new RegExp(`\\b${ordinal}(?:st|nd|rd|th)\\b`, "i").test(text));
  const saysZip = zip !== null && zip.length === 5 && digits.includes(zip);
  return saysName || saysZip;
}

const TENS: Record<string, number> = {
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};
const ORDINAL_WORDS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
  "tenth",
  "eleventh",
  "twelfth",
  "thirteenth",
  "fourteenth",
  "fifteenth",
  "sixteenth",
  "seventeenth",
  "eighteenth",
  "nineteenth",
];

/**
 * "ninety second" in the notes, read back as "92nd": the caller says the
 * street in words and Grace reads it in digits. Without this a correct
 * readback did not count, and the save sent Grace back to confirm it again.
 */
function spokenOrdinal(tokens: readonly string[]): number | null {
  for (const [at, token] of tokens.entries()) {
    const ones = ORDINAL_WORDS.indexOf(token) + 1;
    if (ones > 0) {
      const tens = TENS[tokens[at - 1] ?? ""] ?? 0;
      return ones < 10 || tens === 0 ? tens + ones : null;
    }
  }
  return null;
}

function addressBlockedReason({ callerTexts, agentTexts, address }: Args) {
  if (readBackByAgent(address, agentTexts)) {
    return null;
  }
  // The whole call, not a recent window: on a long call an address given
  // early read as "never given", and the refusal sent Grace back to re-ask it.
  const callerText = callerTexts.join(" . ");
  const streetGiven = extractStreet(callerText) !== null;
  if (streetGiven) {
    if (!hasStreetArg(address)) {
      return ADDRESS_NOT_PASSED_ERROR;
    }
    if (!callerTexts.some((text) => HARD_EMERGENCY.test(text))) {
      return ADDRESS_NOT_READ_BACK_ERROR;
    }
    return null;
  }
  if (callerTexts.some((text) => HARD_EMERGENCY.test(text))) {
    return null;
  }
  if (callerTexts.some((text) => DECLINED_ADDRESS.test(text))) {
    return null;
  }
  // See callsBackLater: the address comes on the next call; save the rest now.
  if (callerTexts.some((text) => callsBackLater(text))) {
    return null;
  }
  const timesAsked = agentTexts.filter((text) => ASKED_FOR_ADDRESS.test(text)).length;
  if (timesAsked >= 3 || agentTexts.some((text) => AS_GIVEN_READBACK.test(text))) {
    return null;
  }
  return ADDRESS_NEEDED_ERROR;
}

const QUESTION_START =
  /^(?:what|what'?s|where|when|why|who|how|can|could|will|would|is|are|do|does)\b|\?\s*$/i;

/** How Grace reads back an address the parser could not take apart; see addressAsGivenNote. */
const AS_GIVEN_READBACK = /\bI have the address as\b/i;

/**
 * 2026-12-01 test call: "nineteen by twelve", "six telaknagar", "near the
 * cashew store seattle". Grace asked for "the full street address,
 * including the street name" three times in nearly the same words, then
 * saved "19 Telaknagar" without ever saying it back. After two asks, the
 * caller has given it as best they can: Grace says it back once in their
 * words, and the plumber confirms the rest on the callback.
 */
export function addressAsGivenNote(
  callerTexts: readonly string[],
  agentTexts: readonly string[],
): string | null {
  if (extractStreet(callerTexts.join(" . ")) !== null) {
    return null;
  }
  if (agentTexts.some((text) => AS_GIVEN_READBACK.test(text))) {
    return null;
  }
  if (agentTexts.filter((text) => ASKED_FOR_ADDRESS.test(text)).length < 2) {
    return null;
  }
  // 2026-12-01 live call: "my dad will call you after like three minutes and
  // he will confirm the street address" was followed by "I have the address
  // as Blumpton" (the business name, misheard). A caller who said the
  // address comes later has given none.
  if (callerTexts.some((text) => DECLINED_ADDRESS.test(text) || callsBackLater(text))) {
    return null;
  }
  const latest = (callerTexts.at(-1) ?? "").trim();
  if (latest.split(/\s+/).length < 2 || /^(?:yes|yeah|no|okay|ok|sure)\b/i.test(latest)) {
    return null;
  }
  // 2026-12-01 live call: "what's my name" after two address asks, with no
  // address given at all, got "I have the address as you provided it". The
  // caller has to have said something an address is made of: a number.
  if (
    QUESTION_START.test(latest) ||
    !callerTexts.some((text) =>
      // "three minutes", "two days" are times, not house numbers.
      /\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\b/i.test(
        text.replace(/\b(?:\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|few|couple(?: of)?)\s+(?:more\s+)?(?:seconds?|minutes?|mins?|hours?|days?|weeks?)\b/gi, " "),
      ),
    )
  ) {
    return null;
  }
  return (
    "[You have asked for the address twice and the caller has given it as best they can. Do " +
    "not ask for it again or ask for a street name. Your whole reply: say \"I have the address " +
    "as\" followed by the address in the caller's own words (house number, street or area, " +
    "landmark, city), and ask if that is right. Once they confirm, save it with createCustomer, " +
    "putting what they said in street. The plumber will confirm the exact address on the call.]"
  );
}

const NAME_ASKED =
  /\b(your name|who am i speaking|what'?s your name|can i (get|have|grab) your name|and your name)\b/i;

/**
 * The callback question, with the caller-ID number already in spoken form.
 * QA 2026-10-13: given only the raw +1 number, the model read it as "plus
 * 2-0-6..." and corrected itself mid-sentence; and the old wording ("ask
 * nothing else this turn") was echoed aloud as "you asked me only one thing
 * this turn".
 */
export function callbackNumberNote(
  callerAni: string | null | undefined,
  name?: { spelled: readonly string[] | null; stated: string | null },
  address?: { street: string | null; zip: string | null },
  agentTexts: readonly string[] = [],
): string {
  const digits = (callerAni ?? "").replace(/\D/g, "").slice(-10);
  const spoken =
    digits.length === 10
      ? `${digits.slice(0, 3)}-${digits.slice(3, 6)}-${digits.slice(6)}`
      : "the number they are calling from";
  // 2026-10-22, Akash: "instead of asking in between to recheck the details,
  // can he just confirm that details at the end of the call?" The number was
  // its own turn, and the name's letters were read back in the middle of the
  // intake — two interruptions where one line at the end does the same work.
  // The address keeps its own read-back in place: it is the longest item, it
  // needs the ZIP with it, and it is the one a wrong value sends a truck to.
  // 2026-10-22, client call: "the system confirmed my address more than
  // three times ... it should only reconfirm it once, at the end of the
  // call, just before ending the conversation." So the address joins this
  // one closing confirmation instead of being read back when it is taken.
  const spokenAddress = addressForConfirmation(address);
  const letters = nameLetters(name);
  // 2026-10-23, client decision: two short questions, not one line. A caller
  // said of the one-line version "how can I understand if you speak the
  // address and number at once". Name and address first; once Grace has
  // read those back, the number on its own (the branch just below).
  if (letters && !nameAndAddressReadBack(agentTexts, name, address)) {
    // 2026-10-24, Yash: "the surname is not being spelled". Told to spell
    // "the name" with both names' letters in brackets, gpt-4o-mini read back
    // "Richard, R-I-C-H-A-R-D" and dropped Mason. It is now handed the line.
    const atAddress = spokenAddress.replace(/^, the address \((.*)\)$/, ", at $1");
    const line = `Let me make sure I have it right: ${letters}${atAddress}. Is that right?`;
    return (
      "[You now have everything you need. Confirm it in TWO short questions, one per turn, and " +
      `this turn is ONLY the first. Say exactly: "${line}" Every name is spelled, the last name ` +
      "too. Do not mention the phone number yet; that is the next question. This is the ONLY " +
      "time the name and address are confirmed. Ask nothing else.]"
    );
  }
  return (
    "[The caller has confirmed their name and address. Your whole reply confirms ONE thing: " +
    `whether ${spoken} is the best number to reach them, read digit by digit, without the +1. ` +
    "Do not save on this turn; save once they answer. Ask nothing else.]"
  );
}

/**
 * 2026-10-26, the client's test scripts: a caller who gives the name, number
 * and address in one breath gets an early save attempt, and the generic
 * "read the address back" refusal made Grace confirm the address, then the
 * number, then the name: three questions where the client asked for two, and
 * the call ran out before the save. When neither has been read back yet, the
 * refusal hands over the same first question the closing note does.
 */
export function nameAndAddressNotReadBackError(
  name: { spelled: readonly string[] | null; stated: string | null },
  address: { street: string | null; zip: string | null },
  agentTexts: readonly string[],
) {
  const letters = nameLetters(name);
  if (!letters || !address.street || nameAndAddressReadBack(agentTexts, name, address)) {
    return null;
  }
  const atAddress = addressForConfirmation(address).replace(/^, the address \((.*)\)$/, ", at $1");
  return {
    error: "name_and_address_not_read_back",
    detail:
      "Do not save yet. Confirm in TWO short questions, one per turn, and this turn is ONLY the " +
      `first. Say exactly: "Let me make sure I have it right: ${letters}${atAddress}. Is that right?" ` +
      "Do not mention the phone number yet. Everything else the caller already gave you is still " +
      "valid: do not ask for it again.",
  } as const;
}

/**
 * Grace has already read the name and the address back: one reply of hers
 * carries both the caller's first name and the house number (in any form,
 * "1748" or our own "1-7-4-8").
 */
function nameAndAddressReadBack(
  agentTexts: readonly string[],
  name?: { spelled: readonly string[] | null; stated: string | null },
  address?: { street: string | null; zip: string | null },
): boolean {
  const first = (name?.spelled?.[0] ?? name?.stated?.split(/\s+/)[0] ?? "").toLowerCase();
  if (!first) {
    // No name to confirm: the address read back is the whole first step.
    return (
      !!address?.street &&
      agentTexts.some((text) => readsBackStreet(text, address.street ?? "", address.zip))
    );
  }
  const spelled = first.toUpperCase().split("").join("-");
  // No street (declined, or an emergency saved without one): the name's
  // spelling read back is the whole of the first question.
  if (!address?.street) {
    return agentTexts.some((text) => text.includes(spelled));
  }
  // 2026-10-23, live call: Grace read the address back without the name in
  // the same breath. Requiring both in ONE reply left this step "not done",
  // so its note fired on all eight remaining turns. The address readback is
  // what is checked; the name only has to have been said back at some point.
  const saidName = agentTexts.some(
    (text) => text.toLowerCase().includes(first) || text.includes(spelled),
  );
  return (
    saidName && agentTexts.some((text) => readsBackStreet(text, address.street ?? "", address.zip))
  );
}

/** The address as it should be spoken in the closing confirmation, or "" when there is none. */
function addressForConfirmation(address?: { street: string | null; zip: string | null }): string {
  if (!address?.street) {
    return "";
  }
  const words = address.street.split(" ");
  const house = words[0] ?? "";
  const spokenStreet = /^\d{3,6}$/.test(house)
    ? [
        house
          .split("")
          .map((digit) => (digit === "0" ? "oh" : digit))
          .join("-"),
        ...words.slice(1),
      ].join(" ")
    : address.street;
  const spokenZip = address.zip
    ? `, ZIP ${address.zip
        .split("")
        .map((digit) => (digit === "0" ? "oh" : digit))
        .join("-")}`
    : "";
  return `, the address (${spokenStreet}${spokenZip})`;
}

/** The caller's name as spoken letters for the closing confirmation, or null when there is no name to confirm. */
function nameLetters(name?: {
  spelled: readonly string[] | null;
  stated: string | null;
}): string | null {
  const words = name?.spelled ?? name?.stated?.split(/\s+/).filter(Boolean) ?? null;
  if (!words || words.length === 0) {
    return null;
  }
  const spelled = words
    .map((word) => withoutAccents(word).replace(/[^a-z]/gi, ""))
    .filter((word) => word.length > 0)
    .map(
      (word) =>
        `${word[0]!.toUpperCase()}${word.slice(1).toLowerCase()}, ${word.toUpperCase().split("").join("-")}`,
    );
  return spelled.length > 0 ? spelled.join(", ") : null;
}

/**
 * True when the address is in, nobody has asked about or been given a callback
 * number, and nothing is saved yet. Same reasoning as the name nudge: a prompt
 * rule alone let the question be crammed into a reply with another question.
 */
export function shouldNudgeForCallbackNumber(args: {
  callerTexts: readonly string[];
  agentTexts: readonly string[];
  customerId?: string | null | undefined;
  leadEverAttempted?: boolean | undefined;
}): boolean {
  if (args.customerId || args.leadEverAttempted) {
    return false;
  }
  if (args.callerTexts.some((text) => HARD_EMERGENCY.test(text))) {
    return false;
  }
  if (extractStreet(args.callerTexts.join(" . ")) === null) {
    return false;
  }
  // QA 2026-10-13: a caller who opened with their address got this note on
  // their very first turn, before Grace even knew the problem or the name, and
  // she spoke the note's own logic aloud. The order is problem, name, address,
  // callback, so the callback question waits until a name has been given.
  const notes = buildCallNotes(args.callerTexts);
  const nameAsked = args.agentTexts.some((text) => NAME_ASKED.test(text));
  if (!notes.statedName && !notes.spelledName && !nameAsked) {
    return false;
  }
  // See zipMissingNote: the closing confirmation waits for the ZIP.
  if (zipStillNeeded(args.callerTexts, args.agentTexts, notes.zip)) {
    return false;
  }
  // The QA 2026-10-13 version of this waited until Grace had already said
  // the house number back, because the address had to be read back before
  // the save. That precondition is gone with the mid-call readback it was
  // waiting on (2026-10-22): this note now DOES the address readback, so
  // waiting for one would deadlock and the call would never reach a
  // confirmation at all.
  // 2026-10-23, live call: Grace asked for the number on her own before
  // reading back the name and address, and because the number had been
  // asked, this stopped firing; the address was never confirmed. It now keeps
  // going until BOTH steps have happened, in whatever order.
  const numberAsked = args.agentTexts.some((text) => NUMBER_ASKED.test(text));
  const readBack = nameAndAddressReadBack(
    args.agentTexts,
    { spelled: notes.spelledName, stated: notes.statedName },
    { street: notes.street, zip: notes.zip },
  );
  // 2026-11-11, round5-09: a caller who read out their own number used to
  // switch this note off completely, because there is no number left to ask
  // for. But the note's FIRST branch is the name-and-address readback, which
  // is still owed, so nothing deterministic drove the close: Grace asked
  // which fixture it was on three turns running and the call ended with
  // nothing saved. A caller who gave their number still gets the readback;
  // only the question asking for a number is dropped, which is why the ask
  // is not required here. The phone itself is read back by the save gate
  // (newNumberNotReadBackError) on the turn after.
  if (spokenPhoneDigits(args.callerTexts) !== null) {
    return !readBack;
  }
  return !(numberAsked && readBack);
}

/** Grace asking for the ZIP code. */
const ZIP_ASKED = /\b(zip|zip code|postal code)\b/i;
/** The caller saying they do not have it. */
const ZIP_UNKNOWN =
  /\b(don'?t|do not|can'?t|cannot) (know|remember|recall)\b[^.?!]{0,25}\bzip\b|\bzip\b[^.?!]{0,25}\b(don'?t|do not|can'?t) (know|remember)\b|\bno idea\b/i;
// Once: the prompt's own rule is to ask for the ZIP once and accept the city
// if they do not know it. Twice made a real-model QA caller who answered
// "in Seattle" get asked again (2026-10-23, scenario feel-05).
const MAX_ZIP_ASKS = 1;

function zipStillNeeded(
  callerTexts: readonly string[],
  agentTexts: readonly string[],
  zip: string | null,
): boolean {
  if (zip !== null || extractStreet(callerTexts.join(" . ")) === null) {
    return false;
  }
  // The notes only take a 98/99 ZIP on its own (see lastZip); for "has the
  // caller given a ZIP at all", any five-digit number other than a house
  // number counts, so an out-of-area caller is never asked again for one.
  const fiveDigitRuns = callerTexts.flatMap((text) =>
    [
      ...collapseSpokenDigits(text).matchAll(
        /(?<!\d)(\d{5})(?!\d)(?!\s+[a-z]+\s+(?:st|street|ave|avenue|rd|road|way|blvd|dr|drive|ln|lane|pl|place|ct|court)\b)/g,
      ),
    ].map((match) => match[1]),
  );
  if (fiveDigitRuns.length > 0) {
    return false;
  }
  if (callerTexts.some((text) => ZIP_UNKNOWN.test(text))) {
    return false;
  }
  return agentTexts.filter((text) => ZIP_ASKED.test(text)).length < MAX_ZIP_ASKS;
}

/**
 * 2026-10-23 client call: Grace read back the caller's whole address with
 * "ZIP unknown" in it, while the caller was still giving it. The closing
 * confirmation fired on the street alone, and the note that asks for a
 * missing ZIP only fires on a turn whose own words carry a whole street
 * ("westlake avenue unit four" has no house number, so it did not). So the
 * ZIP is now asked for, on its own, before the closing confirmation, once,
 * and not when the caller says they do not know it.
 */
export function zipMissingNote(args: {
  callerTexts: readonly string[];
  agentTexts: readonly string[];
}): string | null {
  const notes = buildCallNotes(args.callerTexts);
  if (!notes.statedName && !notes.spelledName) {
    return null;
  }
  if (!zipStillNeeded(args.callerTexts, args.agentTexts, notes.zip)) {
    return null;
  }
  return "[You have their street but not the ZIP code. Your whole reply: ask for the ZIP code. Do not read anything back yet. Ask nothing else.]";
}

/**
 * 2026-12-01 test call: gpt-4o-mini tried createCustomer on five turns
 * before the address or the number was settled. Each refusal cost a second
 * model call, one to two seconds of silence, on a call already slow. When
 * the save is certain to be refused whatever the model passes, it is not
 * offered at all. Only refusals that do not depend on the save's own
 * arguments count: no street from the caller and none said back by Grace,
 * or a number neither given nor asked about.
 */
export function saveCannotSucceedYet(
  callerTexts: readonly string[],
  agentTexts: readonly string[],
): "address_needed" | "callback_number_not_confirmed" | null {
  if (callerTexts.some((text) => HARD_EMERGENCY.test(text) || callsBackLater(text))) {
    return null;
  }
  const streetKnown =
    extractStreet(callerTexts.join(" . ")) !== null ||
    agentTexts.some((text) => extractStreet(text) !== null);
  if (
    !streetKnown &&
    !callerTexts.some((text) => DECLINED_ADDRESS.test(text)) &&
    !agentTexts.some((text) => AS_GIVEN_READBACK.test(text)) &&
    agentTexts.filter((text) => ASKED_FOR_ADDRESS.test(text)).length < 3
  ) {
    return "address_needed";
  }
  if (
    spokenPhoneDigits(callerTexts) === null &&
    !agentTexts.some((text) => NUMBER_ASKED.test(text))
  ) {
    return "callback_number_not_confirmed";
  }
  return null;
}

/**
 * 2026-12-01 test call: asked "is 7-2-0-... the best one to reach you?", the
 * caller said "no", and Grace went straight on to spelling the name. A bare
 * no to the number question is answered first: which number, then.
 */
export function numberDeclinedNote(
  latestCallerText: string,
  lastAgentText: string | undefined,
): string | null {
  if (!lastAgentText || !NUMBER_ASKED.test(lastAgentText) || !/\?\s*$/.test(lastAgentText.trim())) {
    return null;
  }
  const latest = latestCallerText.trim().toLowerCase();
  const numberWords = latest.match(/\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/g) ?? [];
  if (/\d/.test(latest) || numberWords.length >= 3) {
    return null;
  }
  if (!/^(?:no|nope|nah|not really|that'?s not (?:it|right|the (?:best|right) (?:one|number))|wrong number|not that (?:one|number))\b/.test(latest)) {
    return null;
  }
  if (/\b(?:yes|yeah|that'?s fine|it'?s fine|it'?s right|right number)\b/.test(latest)) {
    return null;
  }
  return (
    "[The caller said no to the callback number you read back. Your whole reply: ask what the " +
    "best number to reach them is. Do not move on to anything else and do not read the old " +
    "number again.]"
  );
}

/**
 * 2026-12-04, Amar's call: he said no to the number read back and gave
 * 206-555-0147. The save stays held back until a number the caller said is
 * read back to them (spokenNumberNotReadBack), but nothing told the model
 * so: the reminders said "save now", the model could not, and it ran
 * lookups in a loop without a word. This is the missing instruction.
 */
export function newNumberReadBackNote(
  callerTexts: readonly string[],
  agentTexts: readonly string[],
): string | null {
  // Only as the answer to Grace's own number question (Amar's case). A number
  // given earlier in the call is read back by the closing confirmation, in
  // its order: firing here then put the number ahead of the name and address
  // and the save was refused (QA fullmix-06, round4-05, round4-06).
  const lastAgent = agentTexts.at(-1) ?? "";
  if (!NUMBER_ASKED.test(lastAgent) || !spokenNumberNotReadBack(callerTexts, agentTexts)) {
    return null;
  }
  const digits = spokenPhoneDigits(callerTexts)!;
  if (spokenPhoneDigits(callerTexts.slice(-1)) !== digits) {
    return null;
  }
  const spoken = digits
    .split("")
    .map((d) => (d === "0" ? "oh" : d))
    .join("-");
  return (
    `[The caller gave ${spoken} as their callback number and you have not read it back yet. ` +
    `In this reply read it back once, digit by digit ("And is ${spoken} the best number to reach you?"). ` +
    "Nothing is saved until they say yes; do not say it is saved.]"
  );
}

/** The caller saying the ZIP Grace has is wrong, or that she never took it. */
const ZIP_WRONG =
  /\bzip\b[^.?!]{0,40}\b(?:wrong|not (?:right|correct)|incorrect|again|forgot|missed|didn'?t (?:take|get))\b|\b(?:wrong|incorrect|forgot (?:to take |to get |about )?(?:my |the )?|missed (?:my |the )?|take (?:my |the )?|get (?:my |the )?)zip\b/i;
/** A bare "no" (or "sorry, no it's not") to a readback. */
const SAYS_NO =
  /^(?:(?:sorry|um+|uh+|well|oh)[,\s]+)*(?:no|nope|nah|that'?s not (?:right|correct|it)|it'?s not (?:right|correct)|not correct|not right|wrong|incorrect)\b/i;

/**
 * 2026-12-04, Amar's 3rd call: "can you just take my zip code once again i
 * think that's wrong". Grace read the same ZIP back; he said "no it's not
 * correct" and she asked about his phone number; "you forgot to take my zip
 * code" got the phone number again. A ZIP the caller says is wrong is asked
 * for again, and nothing else happens until it is.
 */
export function zipDisputedNote(
  latestCallerText: string,
  lastAgentText: string | undefined,
): string | null {
  const latest = latestCallerText.trim();
  // A new five-digit ZIP in the same breath is a correction already made.
  if (/\b\d{5}\b/.test(collapseZipWords(latest))) {
    return null;
  }
  const lastAsked = lastAgentText ?? "";
  // QA client1130-04: "no that's not right" to the WHOLE closing readback
  // (name, street and ZIP) is not about the ZIP; that one asks which part.
  const zipOnlyQuestion =
    !/\b[A-Z](?:-[A-Z]){2,}\b/.test(lastAsked) &&
    !/\bhave it right\b/i.test(lastAsked) &&
    !/\b(?:street|st|avenue|ave|road|rd|lane|ln|drive|dr|way|boulevard|blvd|place|pl|court|ct|terrace|parkway)\b/i.test(lastAsked);
  const negatedZipReadback =
    zipOnlyQuestion &&
    ZIP_ASKED.test(lastAsked) &&
    /\?\s*$/.test(lastAsked.trim()) &&
    !/\b(?:number|reach you|call you)\b/i.test(lastAsked) &&
    SAYS_NO.test(latest) &&
    latest.split(/\s+/).length <= 8;
  if (!ZIP_WRONG.test(latest) && !negatedZipReadback) {
    return null;
  }
  return (
    "[The caller says the ZIP code you have is wrong, or that you never took it. Do not read the " +
    "old ZIP again. Your whole reply: if they just gave you a phone number, thank them for it in " +
    "a few words; say sorry, then ask what the correct ZIP code is. Ask nothing else.]"
  );
}

function collapseZipWords(text: string): string {
  const digit: Record<string, string> = {
    zero: "0", oh: "0", one: "1", two: "2", three: "3", four: "4",
    five: "5", six: "6", seven: "7", eight: "8", nine: "9",
  };
  return text
    .toLowerCase()
    .replace(/\b(zero|oh|one|two|three|four|five|six|seven|eight|nine)\b[\s,-]*/g, (_, w: string) => digit[w]!);
}

/**
 * 2026-12-04, Amar's 1st and 3rd calls: he gave a callback number, and on
 * the next turns gpt-4o-mini called createCustomer before Grace had read it
 * back. The gate refused it (phone_differs..., new_callback_number_not_read_back),
 * the model tried again, and each refusal was another model call: replies
 * of 5 to 8 seconds. A number the caller gave that Grace has not said back
 * yet blocks createCustomer whatever its arguments, so it is not offered.
 */
export function spokenNumberNotReadBack(
  callerTexts: readonly string[],
  agentTexts: readonly string[],
): boolean {
  const spoken = spokenPhoneDigits(callerTexts);
  return spoken !== null && !agentTexts.some((text) => saysDigits(text, spoken));
}
