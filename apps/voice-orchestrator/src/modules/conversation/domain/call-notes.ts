import { PROBLEM_ASKED, PROBLEM_WORDS, spokenPhoneDigits } from "./save-readiness";
import { collapseSpokenDigits, withoutFillerAfterNumbers } from "./service-area";
import { reducePhoneticSpelling, spelledWordsIn } from "./spelled-letters";
import { STREET_SUFFIXES } from "./street-name";

/**
 * A running note of what the caller has already said, put in front of every
 * turn so the model works from the facts instead of its memory of a long call.
 *
 * Client feedback on the previous vendor's October calls, and our own test
 * calls on 2026-10-13: "home or business" asked three times after "home";
 * the full address given and then asked for again; a ZIP asked for, never
 * captured, and skipped; a name spelled out letter by letter ("s u m a i l a")
 * then said back as Milo, Myla and Adebailo; "Tony" turned into "Tonya". All
 * of those are the model losing or re-guessing something the caller already
 * gave. Prompt rules alone did not hold, so the facts are restated every turn.
 *
 * Deliberately conservative: only what can be read reliably from the
 * caller's own words goes in. When something is wrong (speech recognition
 * misheard it), the model is told to confirm that one item, never to start
 * the intake again. The latest mention wins, so a caller's correction
 * replaces the earlier value.
 */

export interface CallNotes {
  /** Grace has already asked the caller to spell something. */
  spellingAsked: boolean;
  spelledName: string[] | null;
  statedName: string | null;
  /** A lone word said straight after a first name only; see lastNameOnItsOwn. */
  lastNameMaybe?: string;
  street: string | null;
  /**
   * A digit run too long to be a house number, said right before a street
   * word, when no address parsed out of it. See overlongHouseNumber.
   */
  longHouseNumberRun?: string;
  zip: string | null;
  phone: string | null;
  property: "home" | "business" | null;
  timing: string | null;
  /** Each distinct fixture the caller named, in the words they used, first mention first. */
  fixtures: string[];
  /** What they called about, in their own words; see problemInTheirWords. */
  problemInWords: string | null;
  /**
   * Letters the caller gave when Grace asked them to spell the STREET.
   * 2026-11-30 client call: after "j a m e s o n" for the street, Grace said
   * "Thanks, Jameson" and read the name back as Jameson Smith.
   */
  streetSpelled?: string;
}

/**
 * How a caller actually introduces themselves.
 *
 * 2026-10-22, Akash: "if CSR is asking name and on that time if customer is
 * telling the problem that CSR is not understanding... when a customer is
 * telling everything at the starting... soon after it is asking the same and
 * customer finds that it is just not understanding."
 *
 * Measured against nine realistic openings before touching anything: FIVE
 * lost the name completely, because the only forms recognised were "my name
 * is", "name is", "i go by" and a line-initial "this is". The most common
 * phrasings of all were missing — "I'm Tom Harris", "I am Robert Chen",
 * "hey it's Maria", "Tom Harris here" — so a caller who opened with
 * everything got asked for their name a turn later, which is exactly the
 * "it's just not understanding" complaint.
 *
 * Split in two because the name can come before or after the cue:
 * an introduction PHRASE then the name, or the name then "here"/"speaking".
 */
// (?<!'s ): "my mother's name is bear" is not the caller's name (2026-10-25).
const NAME_STATEMENT =
  /\b(?<!\b(?:last|family|second|street|state|city|road|business|company|restaurant|building|property|shop|store) )(?<!'s )(?:my name is|my name's|name is|i go by|my first name is|first name is|i'?m|i am|this is|it'?s|it is|you'?re speaking (?:with|to)|speaking with|call me|(?:update|change|correct|fix) (?:my |the )?name to)\s+(?:actually\s+|really\s+|just\s+|gonna be\s+|going to be\s+)?([a-z][a-z'-]+)(?:\s+([a-z][a-z'-]+))?/gi;

/** The trailing form: "Tom Harris here", "Dana speaking". */
const NAME_FIRST_STATEMENT =
  /(?:^|[.,!?]\s*)([a-z][a-z'-]+)(?:\s+([a-z][a-z'-]+))?\s+(?:here|speaking)\b/gi;
const NOT_A_NAME = new Set([
  // 2026-11-30 client call: "the name is incorrect" became the name Incorrect.
  "incorrect",
  "different",
  "misspelled",
  "same",
  "a",
  "an",
  "and",
  "the",
  "my",
  "last",
  "first",
  "it",
  "its",
  "it's",
  "i",
  "is",
  "calling",
  "about",
  "for",
  "from",
  "with",
  "here",
  "regarding",
  "so",
  "uh",
  "um",
  "yeah",
  "yes",
  "no",
  "not",
  "just",
  "going",
  "having",
  "gonna",
  "actually",
  "like",
  "your",
  "you",
  "plumbing",
  "all",
  "phase",
  "urgent",
  "important",
  "an",
  "emergency",
  "kind",
  "pretty",
  "really",
  "very",
  "bad",
  "serious",
  "weird",
  "crazy",
  "about",
  "regarding",
  "water",
  "heater",
  "pipe",
  "pipes",
  "drain",
  "toilet",
  "sink",
  "faucet",
  "shower",
  "bathtub",
  "disposal",
  "sewer",
  "sewage",
  "valve",
  "sprinkler",
  "broken",
  "leaking",
  "leaked",
  "clogged",
  "overflowing",
  "flooding",
  "flooded",
  "burst",
  "dripping",
  "running",
  "backed",
  "kitchen",
  "bathroom",
  "basement",
  "upstairs",
  "downstairs",
  "outside",
  "inside",
  "garage",
  "something",
  "nothing",
  "problem",
  "issue",
  "help",
  "need",
  "there",
  "got",
  "want",
  "think",
  "because",
  "well",
  "thing",
  "stuff",
]);

const HOME_WORDS = /\b(home|house|residential|residence|apartment|condo|townhouse|my place)\b/i;
const BUSINESS_WORDS = /\b(business|commercial|office|restaurant|store|shop|building i manage)\b/i;
const TIMING =
  /\b(as soon as possible|asap|right away|right now|today|tonight|tomorrow( morning| afternoon| evening)?|this week|next week|anytime|any time|whenever|no rush|not urgent)\b/gi;

// "your full name" and "your first and last name": 2026-10-25, "What's your
// full name, please?" went unrecognised, so a bare answer to it was not read
// as a name answer.
const NAME_QUESTION =
  /\b(your (?:full |first and last )?name|who am i speaking|what'?s your name|can i (get|have|grab) your name|and your name)\b/i;

/**
 * `turns`, when given, lets a bare answer to "What's your name?" count as the
 * name. QA 2026-10-13: "Ravi Mehta." on its own was not recognised, so
 * Grace kept asking for a name she already had.
 */
export function buildCallNotes(
  rawCallerTexts: readonly string[],
  rawTurns: ReadonlyArray<{ speaker: string; text: string }> = [],
): CallNotes {
  const callerTexts = rawCallerTexts.map(withoutAccents);
  const turns = rawTurns.map((turn) => ({ ...turn, text: withoutAccents(turn.text) }));
  // 2026-11-30 client call: "Could you spell the street name?" made every
  // later run of letters count as a NAME spelling: the street's "j a m e s o
  // n" became the name Jameson, and "the t a p t and p valve" became Tapt.
  // Only a request to spell the name counts.
  const spellingAsked = turns.some(
    (turn) =>
      turn.speaker === "agent" && /\bspell\b/i.test(turn.text) && !STREET_SPELL_ASK.test(turn.text),
  );
  const utterances = nameUtterances(callerTexts, turns);
  const nameTexts = utterances.map((utterance) => utterance.text);
  const statedFound = statedNameAt(
    nameTexts,
    utterances.map((utterance) => utterance.askedForName),
  );
  const leadName = statedFound
    ? null
    : (nameBeforeItsSpelling(nameTexts) ?? nameThenSpelledParts(nameTexts));
  let stated =
    statedFound?.value ??
    answeredName(turns) ??
    leadName ??
    firstNameBeforeSpelling(utterances.filter((utterance) => utterance.answersNameQuestion)) ??
    nameGraceAcknowledged(turns);
  // 2026-10-23 client call: "you are an AI", heard as "u r n a i u r n",
  // became the name "Urn Aiurn". Letters only count as a spelled NAME when
  // there is a reason to read them as one: Grace asked for a spelling, the
  // caller said they are spelling or giving their name, or the letters match
  // the name they gave.
  // Same call, as QA replays it: the caller spells the street unasked, right
  // after giving the address. Letters that match a word of a street the
  // caller has already said, better than they match the name they gave,
  // spell the street.
  {
    const streetWords = callerTexts
      .map((text) => lastStreet([text]))
      .filter((street): street is string => street !== null)
      .flatMap((street) => street.toLowerCase().split(/\s+/))
      .filter((word) => /^[a-z]{4,}$/.test(word));
    const nameWords = (stated ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    for (const utterance of utterances) {
      const letters = (utterance.text.toLowerCase().match(/\b[a-z]\b/g) ?? []).join("");
      if (letters.length < 4 || utterance.answersStreetSpelling) {
        continue;
      }
      const toStreet = Math.max(0, ...streetWords.map((word) => likeness(letters, word)));
      const toName = Math.max(0, ...nameWords.map((word) => likeness(letters, word)));
      if (toStreet >= 0.7 && toStreet > toName) {
        utterance.answersStreetSpelling = true;
        utterance.answersNameQuestion = false;
      }
    }
  }
  const spellings = spelledNamesIn(nameTexts, spellingAsked)
    // Letters answering "spell the street" spell the street.
    .filter((spelling) => utterances[spelling.index]?.answersStreetSpelling !== true)
    .filter((spelling) =>
      // 2026-10-30, Prateek's call: "not t it's d t t for top s m n" became
      // the name "Dttsmn". Letters with no vowel are not a name (Ng still is).
      spelling.words.some((word) => word.length < 3 || /[aeiouy]/.test(word)),
    )
    .filter(
      (spelling) =>
        spellingAsked ||
        utterances[spelling.index]?.answersNameQuestion === true ||
        SPELLING_CONTEXT.test(nameTexts[spelling.index] ?? "") ||
        isOnlyASpelling(nameTexts[spelling.index] ?? "") ||
        (leadName !== null &&
          spelling.words.some((word) =>
            leadName
              .toLowerCase()
              .split(/[\s-]+/)
              .some((stated) => likeness(word, stated) >= SAME_NAME_LIKENESS),
          )) ||
        (statedFound !== null &&
          spelling.words.some((word) =>
            [
              statedFound.value.toLowerCase().replace(/\s+/g, ""),
              ...statedFound.value.toLowerCase().split(/\s+/),
            ].some((stated) => likeness(word, stated) >= SAME_NAME_LIKENESS),
          )),
    );
  // Same call: the name read back as T-E-S-M-O-N-D, the caller said "not t
  // it's d". One letter corrected changes that letter in the last spelling.
  for (let c = nameTexts.length - 1; c >= 0; c -= 1) {
    if (spellings.some((spelling) => spelling.index > c)) {
      break;
    }
    const fix = letterCorrection(nameTexts[c]!);
    const target = spellings.filter((spelling) => spelling.index <= c).at(-1);
    if (!fix || !target) {
      continue;
    }
    const at = target.words.findIndex((word) => word.includes(fix.from));
    if (at >= 0) {
      const words = [...target.words];
      words[at] = words[at]!.replace(fix.from, fix.to);
      spellings.push({ words, index: c });
    }
    break;
  }
  let spelledFound = spellings.at(-1) ?? null;
  // A three-letter spelled run with nothing to corroborate it is far more
  // often speech-recognition debris than a name. Found 2026-10-22 in a real
  // transcript: Grace said "Your name is S-S-K, spelled as you said it."
  // Three letters is kept legitimate when there is a reason to trust it:
  // Grace asked for a spelling, or the caller also SAID a name that it
  // matches ("my name is Bob, B O B").
  if (
    spelledFound &&
    spelledFound.words.length === 1 &&
    (spelledFound.words[0] ?? "").length === 3 &&
    !spellingAsked &&
    !statedFound
  ) {
    spelledFound = null;
  }
  // The LATER of the two wins.
  //
  // 2026-10-22, client call: "when I said goodbye it still used my old name
  // instead of the updated one". A spelled name used to beat a stated one
  // unconditionally, so a caller who spelled a name early and changed it by
  // voice later was stuck with the first one for the rest of the call. Worse,
  // the output guard enforces this same choice, so it actively rewrote the
  // NEW name back to the old one when Grace said it.
  //
  // Order, not kind, decides it: "my name is Akash" then "a k a s h" is a
  // spelling of the name just given (spelled wins, as before), while
  // "a k a s h" then "update my name to Prateek" is a correction.
  let spelled =
    spelledFound && statedFound && statedFound.index > spelledFound.index
      ? null
      : (spelledFound?.words ?? null);
  // 2026-10-28, Prateek's call: "yes my name is cordelia", then "mwangi m w
  // a n g i and last name hartley h a r t l e y". Grace said "your first
  // name is Mwangi" and Cordelia was lost. Two names spelled after a first
  // name already given, with "last name" before the second, are the middle
  // and last names.
  if (spelled?.length === 2 && spelledFound && stated) {
    const firstGiven = stated.split(/\s+/)[0]!.toLowerCase();
    const answer = (nameTexts[spelledFound.index] ?? "").toLowerCase();
    if (
      /\blast name\b/.test(answer) &&
      !/\b(?:first name|name is|my name's)\b/.test(answer) &&
      spelled.every((word) => likeness(word, firstGiven) < SAME_NAME_LIKENESS)
    ) {
      spelled = [firstGiven, ...spelled];
      stated = spelled.map(capitalize).join(" ");
    }
  }
  // The client's Round 4 script 2: "Name... Tran. T R A N. First name Hoang,
  // H O A N G." Spellings are first-then-last unless the caller says which:
  // the one after "first name" is the first name.
  if (spelled?.length === 2 && spelledFound) {
    const lower = (nameTexts[spelledFound.index] ?? "").toLowerCase();
    const at = lower.lastIndexOf("first name");
    const afterLabel = at < 0 ? "" : lower.slice(at).replace(/[^a-z]/g, "");
    if (afterLabel.includes(spelled[1]!) && !afterLabel.includes(spelled[0]!)) {
      spelled = [spelled[1]!, spelled[0]!];
      stated = `${capitalize(spelled[0]!)} ${capitalize(spelled[1]!)}`;
    }
  }
  // The client's Round 4 script 9: "Rosamund Delacroix-Adeyemi. Delacroix,
  // D E L A C R O I X, dash, Adeyemi, A D E Y E M I." Each half of the
  // surname spelled after its own word, and Rosamund was lost: Grace said
  // "Thanks, Delacroix". Two spellings joined by "dash", straight after a
  // first name, are that person's hyphenated last name.
  if (!stated && spelled?.length === 2) {
    const first = firstNameBeforeHyphenated(nameTexts, spelled[0]!, spelled[1]!);
    if (first) {
      spelled = [first, spelled.join("-")];
      stated = `${capitalize(first)} ${spelled[1]!.split("-").map(capitalize).join("-")}`;
    }
  }
  // "Okafor-Bright, O K A F O R, dash, B R I G H T": the two spelled words
  // are one hyphenated last name, not a first and a last.
  const statedWords = stated?.toLowerCase().split(/\s+/) ?? [];
  if (
    spelled &&
    spelled.length === 2 &&
    statedWords.length === 2 &&
    statedWords[1]!.replace(/-/g, "") === spelled.join("")
  ) {
    spelled = [statedWords[0]!, spelled.join("-")];
    stated = `${capitalize(statedWords[0]!)} ${spelled[1]!.split("-").map(capitalize).join("-")}`;
  }
  if (spelled && spelled.length === 1 && stated) {
    spelled = spelled[0]!.includes("-") ? spelled : splitSpelledByStated(spelled[0]!, stated);
    if (spelled.length === 1) {
      spelled = spelledIntoItsSlot(spelled[0]!, stated, spellings, statedFound?.index ?? -1);
    }
  }
  // Grace asked for the LAST name, so what came back is the last name. Without
  // this a spelled reply replaced the first name, and a spoken one was lost.
  const answer = nameTexts.at(-1) ?? "";
  if (stated && lastNameJustAsked(turns)) {
    const first = stated.split(/\s+/)[0]!;
    if (spelled?.length === 1 && spelledFound?.index === nameTexts.length - 1) {
      const earlier = spellings
        .slice(0, -1)
        .filter((spelling) => spelling.words.length === 1)
        .at(-1)?.words[0];
      spelled = [earlier ?? first.toLowerCase(), spelled[0]!];
    } else if (!spelledFound || spelledFound.index !== nameTexts.length - 1) {
      const words = wordsOf(answer).filter((word) => !NAME_ANSWER_FILLER.has(word));
      if (words.length === 1 && canBeName(words[0]!)) {
        stated = `${first} ${capitalize(words[0]!)}`;
      }
    }
  }
  // 2026-10-30, Prateek's call: "walter is my first name n kosi n k o s i is
  // my middle name and brian is my last name". Read as a spelling, that
  // became first name "Nkosi" with no last name, and Walter Nkosi Brian was
  // saved as "Nkosi". Parts the caller labels are those parts.
  let labelledAt = nameTexts.length - 1;
  while (labelledAt >= 0 && labelledNameParts(nameTexts[labelledAt]!) === null) {
    labelledAt -= 1;
  }
  if (
    labelledAt >= 0 &&
    labelledAt >= (statedFound?.index ?? -1) &&
    labelledAt >= (spelledFound?.index ?? -1)
  ) {
    const labels = labelledNameParts(nameTexts[labelledAt]!)!;
    const known = (stated ?? spelled?.join(" ") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    // "winter bond" for a known "winterbone" is that name, cut short by speech recognition.
    const unlessCutShort = (label: string | undefined, had: string | undefined) =>
      label && had && had.length > label.length && had.startsWith(label) ? had : label;
    const knownLast = known.length >= 2 ? known.at(-1) : undefined;
    const first = unlessCutShort(labels.first, known[0]) ?? known[0];
    const middle = labels.middle ?? (known.length === 3 ? known[1] : undefined);
    let last = unlessCutShort(labels.last, knownLast) ?? knownLast;
    if (last === middle || last === first) {
      last = undefined;
    }
    const parts = [first, middle, last].filter((part): part is string => part !== undefined);
    if (first !== undefined && parts.length >= 1) {
      // Only a name already taken as spelled stays one; a said name is not.
      spelled = spelled === null ? null : parts;
      stated = parts.map(capitalize).join(" ");
    }
  }
  // 2026-12-01 test call: "my name is john akash", later "but i want to
  // change my name" and "my name is like akash kumar". The filler kept the
  // new name from being read, so the notes (and the output guard, which
  // enforces them) kept "John" to the goodbye. After the caller asks to
  // change the name, or Grace asks for the correct one, the next name they
  // give is the name, however it is worded.
  const correction = nameCorrection(turns);
  if (correction) {
    const later = turns.slice(correction.at + 1).filter((turn) => turn.speaker === "caller");
    const laterStated = later.some((turn) => statedNameAt([turn.text]) !== null);
    // A run of letters said one by one: "k u m a r". 2026-12-01 live call:
    // "i'm ... that's why i'm" read as the letters i m s i m, and Grace spelled
    // the new last name as I-M-S-I-M. Contractions are not letters.
    const laterLetters = later
      .map((turn) =>
        (
          turn.text
            .toLowerCase()
            .replace(/[a-z]+'[a-z]+/g, " ")
            .match(/\b[a-z](?:[\s,.-]+[a-z]\b){2,}/g) ?? []
        )
          .at(-1)
          ?.replace(/[^a-z]/g, "") ?? "",
      )
      .filter((letters) => letters.length >= 3)
      .at(-1);
    if (!laterStated) {
      stated = correction.value;
      spelled = null;
      // "akash kumar", then "k u m a r" asked for: the spelling is the part it sounds like.
      if (laterLetters) {
        const words = correction.value.toLowerCase().split(/\s+/);
        const scores = words.map((word) => likeness(laterLetters, word));
        const best = scores.indexOf(Math.max(...scores));
        words[best >= 0 && scores[best]! >= 0.5 ? best : words.length - 1] = laterLetters;
        spelled = words;
        stated = words.map(capitalize).join(" ");
      }
    }
  }
  const lastNameMaybe = stated ? lastNameOnItsOwn(utterances, stated) : null;
  const streetSpelling = utterances
    .filter((utterance) => utterance.answersStreetSpelling === true)
    .map((utterance) => (utterance.text.toLowerCase().match(/\b[a-z]\b/g) ?? []).join(""))
    .filter((letters) => letters.length >= 3)
    .at(-1);
  return {
    spellingAsked,
    spelledName: spelled,
    statedName: stated,
    ...(lastNameMaybe ? { lastNameMaybe } : {}),
    street: withStreetSpelling(lastStreet(callerTexts), streetSpelling),
    ...(lastStreet(callerTexts) === null
      ? (() => {
          const run = overlongHouseNumber(callerTexts);
          return run ? { longHouseNumberRun: run } : {};
        })()
      : {}),
    zip: lastZip(callerTexts),
    phone: spokenPhoneDigits(callerTexts),
    property: propertyType(callerTexts),
    timing: lastMatch(callerTexts, TIMING),
    fixtures: mentionedFixtures(callerTexts),
    problemInWords: problemInTheirWords(callerTexts, turns),
    ...(streetSpelling ? { streetSpelled: streetSpelling } : {}),
  };
}

/**
 * The street as heard, with the word the caller spelled replaced by their
 * letters: "1272 jamison drive" spelled "j a m e s o n" is 1272 jameson drive.
 */
function withStreetSpelling(street: string | null, spelled: string | undefined): string | null {
  if (!street || !spelled) {
    return street;
  }
  const words = street.split(/\s+/);
  let best = -1;
  let bestLikeness = 0.7;
  words.forEach((word, at) => {
    const score = likeness(word.toLowerCase(), spelled);
    if (/^[a-z]{3,}$/i.test(word) && score >= bestLikeness) {
      best = at;
      bestLikeness = score;
    }
  });
  if (best < 0) {
    return street;
  }
  words[best] = spelled;
  return words.join(" ");
}

/**
 * 2026-10-22 tester call: two problems in one call, a kitchen sink and a
 * toilet. Asked "both are booked, not one, right?", Grace answered that
 * "both of the toilets" would be looked at — two separate problems collapsed
 * into one, and the wrong one.
 *
 * Nothing in these notes had ever carried WHAT the call was about, so the
 * model was working from its own memory of a long call for the one fact the
 * lead is actually built on. Fixtures are listed verbatim, in the caller's
 * own words, first mention first, exactly like the street and the name:
 * cheap to read, impossible to merge by accident.
 *
 * Capped at three. A fourth is well past the point where a reply could
 * sensibly cover them, and the cap keeps the note short enough that the
 * model still reads the rest of it.
 */
const FIXTURE =
  /\b((?:kitchen|bathroom|master|guest|hall|upstairs|downstairs|basement|outside|outdoor|front|back|main|second|half)\s+)?(water heater|hot water tank|hot water|garbage disposal|disposal|toilet|sink|faucet|tap|shower|bathtub|tub|drain|pipe|sewer line|sewer|septic|sump pump|water line|gas line|main line|valve|spigot|hose bib|sprinkler|boiler|radiator|water softener|dishwasher|washing machine|washer)s?\b/gi;
const MAX_FIXTURES = 3;
/** FIXTURE at the very start of the text. */
const FIXTURE_AHEAD = new RegExp(`^(?:${FIXTURE.source})`, "i");

/**
 * 2026-10-25, the client's test calls: "what plumbing issue are you facing"
 * after he had described it at length ("a galvanized half inch cold water
 * pipe ... corroding the copper ... we tried and tried and could not get it
 * off"), and again on another call after "an intermittent leak in my
 * basement". Neither names a fixture, so the notes carried nothing about the
 * problem and only the message history did, which is capped. Kept in the
 * caller's own words: what answered "what's going on", and anything that
 * reads as a problem, first said first.
 */
const PROBLEM_WORDS_MAX = 400;
const NOT_THE_PROBLEM = /\b(interrupt\w*|let me (?:finish|complete)|be patient|my name is)\b/i;
/**
 * A vendor's pitch is not a customer's problem: "we help local plumbing shops
 * get more calls" went into the notes as what the caller called about, and
 * Grace saved the salesperson as a customer (real-model QA, vendor-08).
 */
const SALES_PITCH =
  /\b(we (?:help|do|offer|provide|work with)|shops like yours|businesses like yours|companies like yours|your (?:business|company|shop)|more (?:calls|customers|leads)|marketing|seo|google (?:ads|visibility|listing))\b/i;

function problemInTheirWords(
  callerTexts: readonly string[],
  turns: ReadonlyArray<{ speaker: string; text: string }>,
): string | null {
  const pieces: string[] = [];
  const take = (text: string): void => {
    const trimmed = text.trim();
    if (
      trimmed &&
      !NOT_THE_PROBLEM.test(trimmed) &&
      !SALES_PITCH.test(trimmed) &&
      !pieces.includes(trimmed)
    ) {
      pieces.push(trimmed);
    }
  };
  if (turns.length > 0) {
    let lastAgent = "";
    for (const turn of turns) {
      if (turn.speaker !== "caller") {
        lastAgent = turn.text;
        continue;
      }
      const answersTheQuestion =
        PROBLEM_ASKED.test(lastAgent) && turn.text.split(/\s+/).length >= 5;
      if (answersTheQuestion || PROBLEM_WORDS.test(turn.text)) {
        take(turn.text);
      }
    }
  } else {
    callerTexts.filter((text) => PROBLEM_WORDS.test(text)).forEach(take);
  }
  const joined = pieces.join(" ").replace(/"/g, "'");
  if (!joined) {
    return null;
  }
  return joined.length > PROBLEM_WORDS_MAX ? `${joined.slice(0, PROBLEM_WORDS_MAX)}...` : joined;
}

function mentionedFixtures(callerTexts: readonly string[]): string[] {
  const found: string[] = [];
  for (const text of callerTexts) {
    for (const match of text.toLowerCase().matchAll(FIXTURE)) {
      const label = `${match[1] ?? ""}${match[2] ?? ""}`.replace(/\s+/g, " ").trim();
      if (!label) {
        continue;
      }
      // A bare "sink" after "kitchen sink" is the same fixture said again,
      // not a second one; a qualified "kitchen sink" after a bare "sink"
      // replaces it, since the caller has now said which one.
      const sameAs = found.findIndex(
        (earlier) => earlier.endsWith(label) || label.endsWith(earlier),
      );
      if (sameAs >= 0) {
        if (label.length > found[sameAs]!.length) {
          found[sameAs] = label;
        }
        continue;
      }
      found.push(label);
    }
  }
  return found.slice(0, MAX_FIXTURES);
}

/**
 * When the caller spelled "k e n t j o h n" as one continuous run but
 * earlier stated "Kent John" (two words), try to split the single spelled
 * word into two. The stated name gives the word count; the split position
 * is found by trying every candidate and picking the one whose part
 * lengths best match the stated word lengths (within tolerance, because
 * STT can mishear "kent" as "kings").
 */
function splitSpelledByStated(singleSpelled: string, stated: string): string[] {
  const statedWords = stated.split(/\s+/).filter(Boolean);
  // 2026-12-01 test call: heard as "Amur Deep Singh", then spelled in one
  // breath "a m a r d double e p s i n g h". The letters end with the last
  // name as said, so that is where they split: Amardeep, Singh. Read back as
  // one run of thirteen letters, it was hard to follow.
  const lastSaid = (statedWords.at(-1) ?? "").toLowerCase().replace(/[^a-z]/g, "");
  if (
    statedWords.length >= 2 &&
    lastSaid.length >= 3 &&
    singleSpelled.endsWith(lastSaid) &&
    singleSpelled.length - lastSaid.length >= 2
  ) {
    return [singleSpelled.slice(0, -lastSaid.length), lastSaid];
  }
  if (statedWords.length !== 2 || singleSpelled.length < 4) {
    return [singleSpelled];
  }
  const [firstLen, secondLen] = [statedWords[0]!.length, statedWords[1]!.length];
  let bestSplit = -1;
  let bestScore = Infinity;
  for (let i = 2; i <= singleSpelled.length - 2; i++) {
    const score = Math.abs(i - firstLen) + Math.abs(singleSpelled.length - i - secondLen);
    if (score < bestScore) {
      bestScore = score;
      bestSplit = i;
    }
  }
  if (bestSplit > 0 && bestScore <= 1) {
    return [singleSpelled.slice(0, bestSplit), singleSpelled.slice(bestSplit)];
  }
  return [singleSpelled];
}

/** The note text for the model, or null when the caller has not given anything yet. */
export function formatCallNotes(notes: CallNotes): string | null {
  const facts: string[] = [];
  if (notes.spelledName) {
    const letters = notes.spelledName
      .map((word) => word.toUpperCase().split("").join("-"))
      .join(" ");
    facts.push(
      `name, spelled out by the caller: ${letters}. ` +
        `${splitForFields(notes.spelledName.map(capitalize).join(" "))}. ` +
        "Use exactly this name; never a different-sounding one",
    );
  } else if (notes.statedName) {
    // The LETTERS of what was actually heard, not just the word.
    //
    // 2026-10-22, second tester: "there are few instances where the csr
    // still guesses big names - i tried with mexican, caucasian and black
    // names". Asked to spell a name it only has by ear, the model supplies
    // the spelling of the nearest name it knows — "Siobhan" read back as
    // S-H-A-V-O-N-N-E. Handing it the exact letters removes the gap it was
    // filling with a guess, and does so for every name equally: a short
    // name from one region is no more or less at risk than a long one from
    // another, which a length rule could never say.
    facts.push(
      `name as heard, spelled ${spellOut(notes.statedName)}. ` +
        `${splitForFields(notes.statedName)}. ` +
        "Confirm it back as EXACTLY those letters, never a different or more familiar-sounding " +
        "spelling, and use whatever they correct it to",
    );
  }
  if (notes.lastNameMaybe) {
    facts.push(
      `right after their first name they said "${notes.lastNameMaybe}" on its own: unless it is ` +
        `part of the address, it is most likely their last name, so ask once "Is ` +
        `${notes.lastNameMaybe} your last name?"`,
    );
  }
  if (notes.street) {
    facts.push(`street address as heard: "${notes.street}"`);
  }
  if (notes.streetSpelled) {
    facts.push(
      `the STREET name, spelled by the caller: ${notes.streetSpelled.toUpperCase().split("").join("-")}. ` +
        "Spell the street this way. These letters are the street, never the caller's name: " +
        "do not call them by it",
    );
  }
  if (!notes.street && notes.longHouseNumberRun) {
    facts.push(
      `they said ${notes.longHouseNumberRun.length} digits in a row before the street ` +
        `("${notes.longHouseNumberRun.split("").join("-")}"). That is TOO LONG to be a house ` +
        `number, so it is a house number and a numbered street run together. Do NOT read it ` +
        `back as a house number and do NOT guess where it splits. Ask once, for the two parts ` +
        `separately: "What's the house number on its own?"`,
    );
  }
  if (notes.zip) {
    facts.push(`ZIP: ${notes.zip.split("").join("-")}`);
  }
  if (notes.phone) {
    const p = notes.phone;
    facts.push(`callback number they gave: ${p.slice(0, 3)}-${p.slice(3, 6)}-${p.slice(6)}`);
  }
  if (notes.property) {
    facts.push(`property: ${notes.property}`);
  }
  if (notes.timing) {
    facts.push(`when they want help: "${neutralTiming(notes.timing)}"`);
  }
  // Kept OUT of `facts` on purpose. Everything in that list is covered by
  // "Never ask again for anything listed here", which is right for a name,
  // an address or a ZIP and badly wrong for a problem: it would stop Grace
  // asking whether the leak is running right now. Listed only when there are
  // SEVERAL, too -- one problem has never been seen getting lost, and adding
  // a line to every turn of every call to fix a two-problem bug would change
  // calls that are working.
  // 2026-10-22, Akash: a caller who says everything in their opening must
  // not be asked any of it again. This used to appear only when there were
  // SEVERAL problems — on the reasoning that one had never been seen getting
  // lost — but a single problem given in the opening breath was then the one
  // thing the notes did not carry, so it survived only in message history,
  // which compaction caps. One problem is now stated too; the "keep them
  // separate" rule still only applies when there is more than one.
  const inTheirWords = notes.problemInWords
    ? ` What they called about, in their own words: "${notes.problemInWords}". Never ask them` +
      " what the problem is again; questions about it are still welcome."
    : "";
  const problems =
    notes.fixtures.length > 1
      ? ` The caller has raised more than one separate problem: ${notes.fixtures.join("; ")}.` +
        " Keep them separate, name each one as the caller did, and never let one stand for the" +
        " other. Questions about each problem are still welcome; it is only the details above" +
        " that must not be asked for again." +
        inTheirWords
      : inTheirWords ||
        (notes.fixtures.length === 1
          ? ` What they called about: the ${notes.fixtures[0]}. Questions about it are still` +
            " welcome; it is only the details above that must not be asked for again."
          : "");
  if (facts.length === 0) {
    return problems ? `[Call notes.${problems}]` : null;
  }
  if (notes.spellingAsked) {
    facts.push("you already asked for a spelling once; do not ask for one again");
  }
  return (
    `[Call notes. Already said by the caller, from speech recognition: ${facts.join("; ")}. ` +
    "Never ask again for anything listed here. If one item looks wrong, confirm that one item once; " +
    `never restart the intake.${problems}]`
  );
}

/**
 * Names the first and last parts separately, so the model never has to split
 * a name itself.
 *
 * 2026-10-22, Akash: "when I say a full name to it, it sometimes just take my
 * first name and say it like twice, so it adds my first name as first name,
 * and even last name." The notes handed over one string ("Tom Harris") and
 * left the split to the model, which sometimes filled both tool fields with
 * the first token. A duplicate is already REFUSED at the save
 * (DUPLICATE_NAME_ERROR in name-grounding.ts), so the record stayed clean —
 * but the caller still heard the wrong name and the save had to round-trip.
 * This removes the guess instead of catching it afterwards.
 */
function splitForFields(fullName: string): string {
  const parts = fullName.split(/\s+/).filter(Boolean);
  const first = parts[0] ?? "";
  if (parts.length < 2) {
    return `that is a FIRST name only: first "${first}", and no last name — leave the last name empty, never repeat "${first}" as both`;
  }
  return `first name "${first}", last name "${parts.slice(1).join(" ")}" — pass them as those two separate fields, and never the same word as both`;
}

/** "Siobhan Okonkwo" -> "S-I-O-B-H-A-N, O-K-O-N-K-W-O". */
/**
 * 2026-10-24, Yash's test call: "my name is alejandro gonzález" went into the
 * notes as "Alejandro Gonz", and Grace spelled it "G-O-N-Z". Every name rule
 * here reads a-z; an accented letter ended the word. "á" is read as "a".
 */
export function withoutAccents(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

export function spellOut(name: string): string {
  return withoutAccents(name)
    .split(/\s+/)
    .map((word) =>
      word
        .replace(/[^a-z]/gi, "")
        .toUpperCase()
        .split("")
        .join("-"),
    )
    .filter((word) => word.length > 0)
    .join(", ");
}

/**
 * The client asked that Grace never say "today" or "tonight" (prompt v49,
 * and OWN_TODAY in output-guard.ts rewrites it in speech). These notes were
 * handing the word straight back as a fact to use -- found 2026-10-22 by
 * reading a whole simulated call's notes turn by turn, where "when they want
 * help: today" sat in every later turn's message. The caller's urgency is
 * what matters and survives; the banned word does not.
 */
function neutralTiming(timing: string): string {
  return /\b(today|tonight)\b/i.test(timing) ? "as soon as possible" : timing;
}

/**
 * Every spelled name and WHICH utterance it came from, oldest first. The
 * index is what lets a later spoken correction win; see buildCallNotes.
 * See spelled-letters.ts for the two spelling shapes this used to miss.
 */
function spelledNamesIn(
  callerTexts: readonly string[],
  spellingAsked: boolean,
): Array<{ words: string[]; index: number }> {
  const found: Array<{ words: string[]; index: number }> = [];
  for (const [index, text] of callerTexts.entries()) {
    // "r e n a t a ... r e n a t a, d u b o i s": the same word spelled
    // twice is one word, not a first name and a middle name.
    const words = spelledWordsIn(withoutStreetSpellings(text), spellingAsked)
      .map((word) => {
        const half = word.length / 2;
        return half >= 3 && word.slice(0, half) === word.slice(half) ? word.slice(0, half) : word;
      })
      .filter((word, at, all) => at === 0 || word !== all[at - 1]);
    if (words.length === 0) {
      continue;
    }
    // Live test, 2026-10-26: "... o k a f o r", then in the next breath
    // "dash b r i g h t". The second half of a hyphenated name joins the
    // first, and keeps its place in the call.
    const before = found.at(-1);
    if (before && /^\W*(?:dash|hyphen)\b/i.test(text) && before.index === index - 1) {
      const lastWord = before.words.length - 1;
      before.words[lastWord] = `${before.words[lastWord]}-${words[0]}`;
      before.words.push(...words.slice(1));
      continue;
    }
    found.push({ words, index });
  }
  return found;
}

/**
 * 2026-10-23, client call: "my name is Siobhan" / "Okonkwo", then each name
 * spelled separately when asked. Only the LATEST spelling was kept, and as
 * the whole name, so the customer was saved as first name "Okonkwo" with no
 * last name, and Grace closed with "You're all set, Okonkwo".
 *
 * A single spelled word goes in the slot of the stated word it resembles,
 * and the other slot keeps an earlier spelling of it, or the stated word.
 * A spelling that resembles neither is left as it was, since then there is
 * nothing to say which name it is.
 */
function spelledIntoItsSlot(
  word: string,
  stated: string,
  spellings: ReadonlyArray<{ words: string[]; index: number }>,
  statedIndex: number,
): string[] {
  const statedWords = stated.toLowerCase().split(/\s+/).filter(Boolean);
  // 2026-11-05: this used to bail on anything that was not exactly two
  // words, which silently dropped the middle name of a three-word name the
  // moment the caller spelled any part of it:
  //
  //   "my name is Harold James Winterbone"
  //   "Winterbone, W-I-N-T-E-R-B-O-N-E"   ->  saved as "Harold Winterbone"
  //
  // Spelling a name back is what a caller does when they want it RIGHT, so
  // losing a part at exactly that moment is the worst time to lose it. Any
  // number of parts is placed now; the two-part case behaves as before.
  if (statedWords.length < 2) {
    return [word];
  }
  const slotOf = (spelledWord: string): number | null => {
    // "okafor-bright" is placed by "okafor".
    const candidate = spelledWord.split("-")[0]!;
    let best: number | null = null;
    let bestScore = 0;
    statedWords.forEach((statedWord, at) => {
      const score = likeness(candidate, statedWord);
      if (score >= SAME_NAME_LIKENESS && score > bestScore) {
        best = at;
        bestScore = score;
      }
    });
    return best;
  };
  // 2026-10-25, the client: "name is donald burke b e r g not p". "berg" is
  // not close enough to "burke" to place by sound, and taking it as the
  // whole name dropped Donald. Letters said in the same breath as a full
  // name, unlike the first name, spell the last.
  const sameBreath = spellings.at(-1)?.index === statedIndex;
  // Letters in the same breath as a full name spell its LAST part, not its
  // first (2026-10-25, "donald burke b e r g not p").
  const slot =
    slotOf(word) ??
    (sameBreath && likeness(word, statedWords[0]!) < SAME_NAME_LIKENESS
      ? statedWords.length - 1
      : null);
  if (slot === null) {
    return [word];
  }
  const earlierFor = (at: number) =>
    spellings
      .slice(0, -1)
      .filter((spelling) => spelling.index >= statedIndex && spelling.words.length === 1)
      .map((spelling) => spelling.words[0]!)
      .reverse()
      .find((candidate) => slotOf(candidate) === at);
  // Every part the caller gave is kept; only the spelled one is replaced,
  // and any other part they spelled earlier wins over what was merely heard.
  const result = statedWords.map((statedWord, at) => earlierFor(at) ?? statedWord);
  // Live test, 2026-10-26: "desmond okaforbright", then "o k a f o r dash"
  // (the rest came in the next breath). Letters spelling only the start of
  // the name already given do not cut it short.
  const given = statedWords[slot]!;
  result[slot] =
    word.length >= 3 && given.length > word.length && given.startsWith(word) ? given : word;
  return result;
}

/**
 * The whole utterance is letters ("a l e x a n d e r", "s for sam, i for
 * india"): nobody says that by accident. The "u r n a i u r n damas" kind of
 * debris always comes with ordinary words around it.
 */
function isOnlyASpelling(text: string): boolean {
  const tokens = reducePhoneticSpelling(text)
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  // "it's y a s h", "no it's j o s h": a few words of lead-in, then letters.
  while (tokens.length > 0 && SPELLING_LEAD_IN.has(tokens[0]!)) {
    tokens.shift();
  }
  return (
    tokens.length >= 3 &&
    tokens.every((token) => token.length === 1 || token === "double" || token === "triple")
  );
}

const SPELLING_LEAD_IN = new Set([
  "its",
  "it",
  "is",
  "thats",
  "that",
  "no",
  "yes",
  "yeah",
  "okay",
  "ok",
  "so",
  "um",
  "uh",
  "well",
  "actually",
]);

/** The caller saying that what follows is their name, or a spelling. */
const SPELLING_CONTEXT = /\b(spell|spelled|spelling|name|names)\b/i;

/** How alike two words are, from 0 to 1: one minus the edit distance over the longer length. */
const SAME_NAME_LIKENESS = 0.5;
function likeness(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, k) => k);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0]!;
    previous[0] = i;
    for (let k = 1; k <= b.length; k += 1) {
      const above = previous[k]!;
      previous[k] = Math.min(
        above + 1,
        previous[k - 1]! + 1,
        diagonal + (a[i - 1] === b[k - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return 1 - previous[b.length]! / Math.max(a.length, b.length, 1);
}

/**
 * The caller's words as they were said, for reading a NAME out of them.
 *
 * 2026-10-23, client calls: a name said with a pause in it arrives as two
 * utterances, "yes my name is trevor" then "lindquist", and the last name was
 * dropped because each was read on its own. Back-to-back caller utterances,
 * with nothing from Grace between them, are one thing said, so they are read
 * as one. Only possible when the transcript is at hand and matches.
 *
 * A spelling cut in half is joined too: "the last name is lindquist l i n d",
 * then, after Grace talked over the pause, "q v i s t". Grace said "Your name
 * is Qvist" and asked for the address. Only joined when the letters so far
 * are the START of a word just said, so they cannot be a finished spelling,
 * and the next utterance is nothing but letters.
 */
function nameUtterances(
  callerTexts: readonly string[],
  turns: ReadonlyArray<{ speaker: string; text: string }>,
): Array<{
  text: string;
  answersNameQuestion: boolean;
  askedForName: boolean;
  answersStreetSpelling?: boolean;
}> {
  const fromTurns = turns.filter((turn) => turn.speaker === "caller").map((turn) => turn.text);
  const matches =
    fromTurns.length === callerTexts.length &&
    fromTurns.every((text, index) => text === callerTexts[index]);
  const said: Array<{
    text: string;
    answersNameQuestion: boolean;
    askedForName: boolean;
    answersStreetSpelling?: boolean;
  }> = [];
  if (matches) {
    let previousWasCaller = false;
    let lastAgent = "";
    for (const turn of turns) {
      if (turn.speaker === "caller" && previousWasCaller && said.length > 0) {
        said[said.length - 1]!.text = `${said.at(-1)!.text} ${turn.text}`;
      } else if (turn.speaker === "caller") {
        said.push({
          text: turn.text,
          answersNameQuestion:
            NAME_QUESTION.test(lastAgent) ||
            (/\bspell\b/i.test(lastAgent) && !STREET_SPELL_ASK.test(lastAgent)),
          askedForName: NAME_QUESTION.test(lastAgent),
          answersStreetSpelling: STREET_SPELL_ASK.test(lastAgent),
        });
      } else {
        lastAgent = turn.text.replace(/[’‘]/g, "'");
      }
      // 2026-10-23 client call: "okay my name" / Grace: "Yes, I'm here" /
      // "is barry allen". Grace was talked over two words in, so the caller
      // never stopped: a reply cut off before its end does not separate what
      // they said on either side of it. A finished reply ends in punctuation.
      previousWasCaller =
        turn.speaker === "caller" || (previousWasCaller && !/[.!?]["')\]]*\s*$/.test(turn.text));
    }
  } else {
    said.push(
      ...callerTexts.map((text) => ({ text, answersNameQuestion: false, askedForName: false })),
    );
  }
  const joined: Array<{
    text: string;
    answersNameQuestion: boolean;
    askedForName: boolean;
    answersStreetSpelling?: boolean;
  }> = [];
  for (const piece of said) {
    const before = joined.at(-1);
    if (before !== undefined && endsMidSpelling(before.text) && isOnlyLetters(piece.text)) {
      before.text = `${before.text} ${piece.text}`;
    } else {
      joined.push({ ...piece });
    }
  }
  return joined;
}

/** Grace asking to spell the street, road, city or address, not the name. */
const STREET_SPELL_ASK =
  /\bspell\b[^.?!]*\b(?:street|road|avenue|drive|boulevard|lane|way|court|place|address|city|town)\b/i;

const LAST_NAME_QUESTION = /\b(last name|surname|family name)\b/i;
const NAME_ANSWER_FILLER = new Set([
  "it",
  "its",
  "it's",
  "is",
  "yes",
  "yeah",
  "sure",
  "oh",
  "uh",
  "um",
  "my",
  "last",
  "name",
  "s",
]);

/**
 * 2026-10-30, Prateek's call: "it's cassandra", Grace asked for the address,
 * and "oakley" came straight after. The last name was dropped, and Cassandra
 * had to say it again twice. A lone name-like word answering whatever Grace
 * asked next, when only a first name is known, is most likely the last name,
 * but could be a place, so it is offered to the model to confirm, not taken.
 */
function lastNameOnItsOwn(
  utterances: ReadonlyArray<{ text: string; answersNameQuestion: boolean }>,
  stated: string,
): string | null {
  if (stated.split(/\s+/).length !== 1) {
    return null;
  }
  for (let k = utterances.length - 1; k >= 1; k -= 1) {
    const before = utterances[k - 1]!;
    const gaveTheName =
      before.answersNameQuestion || wordsOf(before.text).includes(stated.toLowerCase());
    if (!gaveTheName || utterances[k]!.answersNameQuestion) {
      continue;
    }
    const words = wordsOf(utterances[k]!.text).filter((word) => !NAME_ANSWER_FILLER.has(word));
    const word = words[0];
    if (
      words.length === 1 &&
      word !== undefined &&
      canBeName(word) &&
      !UNIT_WORDS.has(word) &&
      word !== stated.toLowerCase() &&
      !/\d/.test(collapseSpokenDigits(utterances[k]!.text))
    ) {
      return capitalize(word);
    }
  }
  return null;
}

/** Grace's latest words asked for the last name, and the caller has answered since. */
function lastNameJustAsked(turns: ReadonlyArray<{ speaker: string; text: string }>): boolean {
  let lastAgent = turns.length - 1;
  while (lastAgent >= 0 && turns[lastAgent]!.speaker !== "agent") {
    lastAgent -= 1;
  }
  return (
    lastAgent >= 0 &&
    lastAgent < turns.length - 1 &&
    LAST_NAME_QUESTION.test(turns[lastAgent]!.text)
  );
}

/** "not t it's d", "not a t, a d": one letter of a spelling corrected. */
function letterCorrection(text: string): { from: string; to: string } | null {
  const match =
    /\bnot\s+(?:an?\s+)?([a-z])\s*,?\s+(?:it'?s|its|it is|but|that'?s)\s+(?:an?\s+)?([a-z])\b/.exec(
      text.toLowerCase(),
    ) ?? /\bnot\s+(?:an?\s+)?([a-z])\s*,\s*(?:an?\s+)?([a-z])\b/.exec(text.toLowerCase());
  return match?.[1] && match[2] && match[1] !== match[2] ? { from: match[1], to: match[2] } : null;
}

/**
 * Name parts the caller labels, either way round: "walter is my first name",
 * "my last name is brian", "nkosi middle name". Letters spelled with a part
 * win over the word, so "n kosi n k o s i is my middle name" is "nkosi".
 * Null when no part is labelled with a usable name.
 */
function labelledNameParts(
  text: string,
): { first?: string; middle?: string; last?: string } | null {
  const tokens = wordsOf(text);
  if (tokens.some((token) => NAME_PART_QUESTION.has(token))) {
    return null;
  }
  const found: { first?: string; middle?: string; last?: string } = {};
  let boundary = 0;
  for (let k = 0; k < tokens.length; k += 1) {
    const part = namePartAt(tokens, k);
    if (!part) {
      continue;
    }
    const labelEnd = tokens[k] === "surname" ? k + 1 : k + 2;
    let value: string | null = null;
    if (tokens[k - 1] === "my" && tokens[k - 2] === "is") {
      value = nameAtEnd(tokens.slice(boundary, k - 2));
    } else {
      let end = labelEnd;
      while (end < tokens.length && tokens[end] !== "and" && !namePartAt(tokens, end)) {
        end += 1;
      }
      let start = labelEnd;
      while (start < end && LABEL_FILLER.has(tokens[start]!)) {
        start += 1;
      }
      const after = tokens.slice(start, end);
      value = nameAtStart(after) ?? (k > boundary ? nameAtEnd(tokens.slice(boundary, k)) : null);
      boundary = end;
    }
    if (value) {
      found[part] = value;
    }
    boundary = Math.max(boundary, labelEnd);
  }
  return Object.keys(found).length > 0 ? found : null;
}

/** Between a label and its name: "last name IS smith", "first name WOULD BE ...". */
const LABEL_FILLER = new Set(["is", "its", "it", "s", "would", "be", "will"]);

const NAME_PART_QUESTION = new Set(["what", "whats", "which", "who", "how", "did", "do", "does"]);

function namePartAt(tokens: readonly string[], k: number): "first" | "middle" | "last" | null {
  if (tokens[k] === "surname") {
    return "last";
  }
  if (tokens[k + 1] !== "name") {
    return null;
  }
  switch (tokens[k]) {
    case "first":
      return "first";
    case "middle":
      return "middle";
    case "last":
    case "family":
      return "last";
    default:
      return null;
  }
}

/** The name ending these words: a spelled run of two or more letters, else the last name-like word. */
function nameAtEnd(tokens: readonly string[]): string | null {
  let letters = "";
  let k = tokens.length - 1;
  while (k >= 0 && tokens[k]!.length === 1) {
    letters = tokens[k] + letters;
    k -= 1;
  }
  if (letters.length >= 2) {
    return letters;
  }
  const word = tokens.filter((token) => token !== "and" && canBeName(token)).at(-1);
  return word ?? null;
}

/** The name starting these words: the spelled run after it if there is one, else the word. */
function nameAtStart(tokens: readonly string[]): string | null {
  const firstWord = tokens.findIndex((token) => token.length > 1);
  // "o y e l a r a n oylaran": spelled first, then said.
  const leading = tokens.slice(0, firstWord < 0 ? tokens.length : firstWord).join("");
  if (leading.length >= 2) {
    return leading;
  }
  let letters = "";
  for (const token of tokens.slice(firstWord + 1)) {
    if (token.length !== 1) {
      break;
    }
    letters += token;
  }
  if (letters.length >= 2) {
    return letters;
  }
  const word = tokens[firstWord];
  return word !== undefined && canBeName(word) ? word : null;
}

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function isOnlyLetters(text: string): boolean {
  const words = wordsOf(text);
  return words.length > 0 && words.every((word) => word.length === 1);
}

/** "lindquist l i n d": the trailing letters begin a word said just before, and stop short of it. */
function endsMidSpelling(text: string): boolean {
  const words = wordsOf(text);
  let letters = "";
  let k = words.length - 1;
  while (k >= 0 && words[k]!.length === 1) {
    letters = words[k] + letters;
    k -= 1;
  }
  if (letters.length < 2) {
    return false;
  }
  return words
    .slice(0, k + 1)
    .some((word) => word.length > letters.length && word.startsWith(letters));
}

/**
 * Prepositions and fillers that follow an introduction cue without being a
 * name. "this is Tom at 4512 maple street" captured "Tom At" as the full
 * name before this existed (2026-10-22), because "at" was in neither list.
 */
const NOT_A_NAME_EXTRA = new Set([
  // 2026-12-04, Amar's 1st call: "will the technician call me before
  // arriving" made the name "Before". Words that follow "call me" when it
  // is about being phoned.
  "before",
  "after",
  "first",
  "back",
  "ahead",
  "when",
  "once",
  "later",
  "today",
  "tonight",
  "tomorrow",
  "sometime",
  "anytime",
  "asap",
  "beforehand",
  "directly",
  "instead",
  "again",
  "around",
  "between",
  "soon",
  "whenever",
  // QA amar-04 (Amar's 4th script): "it's david thompson but can you book
  // it under my wife's name" made the last name "Thompson But".
  "but",
  "or",
  "though",
  "although",
  "because",
  "cause",
  "could",
  "would",
  // 2026-10-25: "this is chris said ...", "it's plus one eight seven ...".
  "said",
  "plus",
  // 2026-10-25, replaying every recorded call: "i'm doing good", "i am if you
  // can repeat", "i'm lonely", "i am new", "this is jordan quick question",
  // "this is george cancel my appointment", "add it" (for a last name), "it's
  // huge", "i am old". Ordinary words that follow "I'm" and "it's" all day.
  // Not Will, Hope, Faith or Grace, which are names too.
  "doing",
  "if",
  "new",
  "lonely",
  "quick",
  "cancel",
  "add",
  "huge",
  "old",
  // 2026-10-27, Prateek's test calls: "it's full" and "it's sometime soon"
  // became the names Full and Sometime.
  "full",
  "sometime",
  "soon",
  "fine",
  "good",
  "sorry",
  "calling",
  "looking",
  "trying",
  "having",
  "going",
  "getting",
  "done",
  "ready",
  "busy",
  "tired",
  "glad",
  "happy",
  "at",
  "in",
  "on",
  "near",
  "by",
  "over",
  "under",
  "to",
  "out",
  "up",
  "down",
  "back",
  "still",
  "now",
  "today",
  "tonight",
  "home",
  "house",
  "work",
  "office",
  "sorry",
  "hi",
  "hey",
  "hello",
  "speaking",
  "here",
  "trying",
  "wondering",
  "hoping",
  "worried",
  "concerned",
  "frustrated",
  "upset",
  "afraid",
  "street",
  "avenue",
  "road",
  "drive",
  "lane",
  "place",
  "court",
  "address",
  "number",
  "phone",
  "zip",
  "plumber",
  "technician",
  "appointment",
  "estimate",
  "quote",
  "service",
  // Found by hunting false positives after widening the patterns above
  // (2026-10-22): "it's been going for an hour" gave "Been", "i'm good
  // thanks" gave "Good Thanks", "i am done with it" gave "Done", and
  // "i'm here" gave "I'm" itself.
  "been",
  "being",
  "good",
  "great",
  "fine",
  "done",
  "ready",
  "busy",
  "free",
  "available",
  "able",
  "thanks",
  "thank",
  "please",
  "im",
  "ive",
  "ill",
  "id",
  "youre",
  "theyre",
  "thats",
  "theres",
  "whats",
  "dont",
  "cant",
  "wont",
  "didnt",
  "isnt",
  "arent",
  "me",
  "mine",
  "us",
  "we",
  "they",
  "them",
  // Conversational filler taken as a NAME on real calls, found 2026-10-22 by
  // running the last 100 calls' transcripts back through this parser:
  // "okay" became the name Okay, "yeah sure" became Sure, and "go ahead"
  // became Go Ahead. One transcript has Grace saying: 'your name is spelled
  // "O-K-A-Y, T-H-A-T apostrophe S, R-I-G-H-T"'.
  "okay",
  "ok",
  "kay",
  "alright",
  "sure",
  "right",
  "correct",
  "yep",
  "yup",
  "nope",
  "nah",
  "go",
  "ahead",
  "hold",
  "wait",
  "hang",
  "there",
  "definitely",
  "absolutely",
  "exactly",
  "perfect",
  "cool",
  "awesome",
  "maybe",
  "probably",
  "anyway",
  "nothing",
  "anything",
  "everything",
  "someone",
  "somebody",
  "anyone",
  // 2026-10-23, an emergency call: "i'm actually also smelling something
  // burning" gave the name "Also". With a name on file Grace never asked for
  // the real one, and saved the emergency lead under "Also". An earlier call
  // had "hello, it's yours" saved as "Yours". Adverbs and possessives that
  // follow "i'm" or "it's" in ordinary speech.
  "also",
  "too",
  "even",
  "only",
  "yours",
  "his",
  "hers",
  "ours",
  "theirs",
  "kinda",
  "sorta",
  "literally",
  "basically",
  "honestly",
  "currently",
  "already",
  "always",
  "never",
  "little",
  "bit",
  "quite",
  "super",
  "totally",
  "completely",
  "glad",
  "happy",
  // From the same 10-day sweep: "it's where is it" overwrote "Paul Allen"
  // with "Where", "it's spelled" gave "Spelled", "this is seattle" gave
  // "Seattle".
  "where",
  "what",
  "when",
  "who",
  "why",
  "how",
  "which",
  "whatever",
  "spelled",
  "spell",
  "spelling",
  "seattle",
  "washington",
  "tacoma",
  "bellevue",
  "redmond",
  "kirkland",
  "renton",
  "everett",
  "bothell",
  "lynnwood",
  "state",
  "city",
  "wrong",
  // QA 2026-10-23 (v38-02): "it's actively leaking" gave the name Actively,
  // which then kept Grace from ever asking for the real one. Adverbs that
  // describe a leak; none of them is anyone's name.
  "actively",
  "constantly",
  "continuously",
  "slowly",
  "quickly",
  "suddenly",
  "badly",
  "barely",
  "mostly",
  "partly",
  "slightly",
  "heavily",
  "randomly",
  "rapidly",
  "steadily",
  "nearly",
  "occasionally",
  "frequently",
  "usually",
  "finally",
  "recently",
  // The same replay of every prefix of every call: "if i'm unhappy do you
  // care", "it's somewhat wet", "as long as it's upfront", and a tester
  // playing the receptionist ("hi this is grace at all phase plumbing").
  "unhappy",
  "somewhat",
  "upfront",
  "grace",
  "nervous",
  "scared",
  "annoyed",
  "angry",
  "mad",
  "sad",
  "aware",
  "certain",
  "are",
  "were",
  "be",
  "has",
  "have",
  "had",
  "can",
  "could",
  "will",
  "would",
  "should",
]);

/**
 * Whether a captured token can be a person's name at all.
 *
 * Checked against the FIXTURE pattern as well as the word lists, so the two
 * cannot drift: 2026-10-22 measurement found "dishwasher", "washer",
 * "boiler", "septic" and "sump pump" being saved as caller NAMES when the
 * caller answered the name question with their problem — every one of them
 * a word this module's own fixture detector already knew.
 *
 * An "-ing" word of six letters or more is rejected too, which covers
 * "calling", "having", "trying", "looking", "wondering" and the rest in one
 * rule rather than a list that keeps growing. It costs a real surname like
 * Harding, and the cost is one extra question; accepting "Trying" as a name
 * writes it to the customer record.
 */
/**
 * Beyond a first and second word, how many more a spoken name may absorb.
 * "jose de la cruz" needs two; the cap keeps a mis-parse small rather than
 * letting a whole sentence become a surname.
 */
const MAX_EXTRA_NAME_WORDS = 3;

/**
 * QA vendor-02, on the live code too: asked whether water was backing up,
 * the caller said only "Maria Lopez." Grace answered "Thanks, Maria", but
 * nothing here took it as a name, so the notes told her to ask for it, and
 * she asked twice. A reply that is nothing but one to three name-like words,
 * which Grace's very next reply then calls the caller by, is their name.
 */
function nameGraceAcknowledged(
  turns: ReadonlyArray<{ speaker: string; text: string }>,
): string | null {
  let found: string | null = null;
  for (let i = 0; i + 1 < turns.length; i += 1) {
    const said = turns[i]!;
    const reply = turns[i + 1]!;
    if (said.speaker !== "caller" || reply.speaker !== "agent") {
      continue;
    }
    const words = said.text
      .trim()
      .replace(/[.!,]+$/, "")
      .split(/\s+/)
      .filter(Boolean);
    if (words.length < 1 || words.length > 3 || !words.every(canBeName)) {
      continue;
    }
    const first = words[0]!.toLowerCase().replace(/[^a-z'-]/g, "");
    const calledBy = new RegExp(`(?:^|[,.!?]\\s*|\\b(?:thanks|thank you|got it|okay|great|hi|hello|nice to meet you),?\\s+)${first}\\b`, "i");
    if (calledBy.test(reply.text)) {
      found = words.map((word) => capitalize(word.toLowerCase().replace(/[^a-z'-]/g, ""))).join(" ");
    }
  }
  return found;
}

function canBeName(token: string): boolean {
  // Apostrophes are stripped for the LOOKUP (so "i'm" tests as "im" and
  // "don't" as "dont"); a real apostrophe name like O'Brien is unaffected,
  // since nothing in the lists matches "obrien".
  const word = token.toLowerCase().replace(/[^a-z]/g, "");
  if (word.length < 2) {
    return false;
  }
  if (NOT_A_NAME.has(word) || NOT_A_NAME_EXTRA.has(word)) {
    return false;
  }
  // 2026-10-26, Yash's test call: "cms here" became the name "Cms, C-M-S".
  // Three or more letters with no vowel are not a spoken name (Ng still is).
  if (word.length >= 3 && !/[aeiouy]/.test(word)) {
    return false;
  }
  if (word.length >= 6 && word.endsWith("ing")) {
    return false;
  }
  // 2026-10-23 client calls: "it's four twelve unit four twelve" gave the
  // name Four Twelve, and "i am unable to understand" gave Unable, which was
  // saved on the lead. A spoken number is never a first name, and these
  // endings are adjectives far more often than names (Mable and Clive are
  // shorter than the cut-off, so they still pass).
  if (SPOKEN_NUMBERS.has(word)) {
    return false;
  }
  if (word.length >= 6 && /(?:able|ible|ful|less|ous)$/.test(word)) {
    return false;
  }
  return !new RegExp(`^(?:${FIXTURE.source})$`, "i").test(word);
}

const SPOKEN_NUMBERS = new Set([
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
  "hundred",
  "thousand",
  "double",
  "triple",
]);

/**
 * Words a name is almost never followed by. "i am unable TO understand", "i'm
 * sorry ABOUT that": after a loose cue (i'm, i am, it's, this is) the word in
 * the name slot is describing something, not naming anyone, when one of these
 * comes straight after it. Not "and", "at", "from" or "with": "i'm Tom and I
 * have a leak", "this is Tom at 4512 Maple", "Tom from the restaurant" are
 * how people actually introduce themselves.
 */
// "than": 2026-10-24, Prateek's test call: "it's better than i do" became
// the name "Better Than", and Grace asked him to spell it mid-address.
const NOT_AFTER_A_NAME = /^\s+(?:to|about|that|of|if|because|so|the|a|an|than)\b/i;
const LOOSE_CUE = /^(?:i'?m|i am|it'?s|it is|this is)\b/i;

/** "the last name is Lindquist", "surname's Okonkwo". */
const LAST_NAME_STATEMENT =
  /\b(?:last name|surname|family name|second name)(?:\s+is|'s|\s+would be|\s+will be)?\s+([a-z][a-z'-]+)/gi;

/**
 * The most recent stated name and which utterance it came from.
 *
 * 2026-10-23, client call: "it's trevor and the last name is lindquist" made
 * LINDQUIST the first name, since "name is X" was read as a whole name
 * wherever it appeared. A last-name statement now sets the last name only,
 * and a first name restated on its own keeps the last name it already had.
 */
function statedNameAt(
  callerTexts: readonly string[],
  askedForName: readonly boolean[] = [],
): { value: string; index: number } | null {
  type Said = {
    index: number;
    at: number;
    first?: string;
    second?: string;
    last?: string;
    loose?: boolean;
    /** A word followed by its own letters ("nguyen n g u y e n"). */
    own?: string;
  };
  const said: Said[] = [];
  for (const [index, text] of callerTexts.entries()) {
    // "my name is todd todd allen": a stutter, not a first and last name
    // (2026-10-23; the save was then refused as "first and last name are
    // identical" and the retry dropped Allen).
    const lower = text.toLowerCase().replace(/\b([a-z']+)(?:[\s,.]+\1\b)+/g, "$1");
    for (const pattern of [NAME_STATEMENT, NAME_FIRST_STATEMENT]) {
      for (const match of lower.matchAll(pattern)) {
        const at = match.index ?? 0;
        const end = at + match[0].length;
        const second = match[2] ?? "";
        const firstEnd = second ? at + lower.slice(at, end - second.length).trimEnd().length : end;
        if (LOOSE_CUE.test(match[0]) && NOT_AFTER_A_NAME.test(lower.slice(firstEnd))) {
          continue;
        }
        // 2026-10-27, Prateek's test calls: "the drain is not draining and
        // it's full" and "no rush at all but just tell me it's sometime soon"
        // gave the names Full and Sometime. "it's" joined on by one of these
        // words describes something; "well it's trevor" and "hey it's maria"
        // still introduce a name.
        if (
          /^it(?:'?s| is)\b/.test(match[0]) &&
          /\b(?:and|but|me|that|because|cause|if|when|since|think|guess|hope)\s+$/.test(
            lower.slice(0, at),
          )
        ) {
          continue;
        }
        // 2026-10-23, live call: correcting the street read back to him, the
        // caller said "yes it's it's pontler roy way", and Grace began calling
        // him Pontler. After a loose cue, a street type within the next two
        // words makes it a street.
        if (
          LOOSE_CUE.test(match[0]) &&
          (lower.slice(at + match[0].indexOf(match[1] ?? "")).match(/[a-z0-9']+/g) ?? [])
            .slice(1, 3)
            .some((word) => STREET_SUFFIXES.has(word))
        ) {
          continue;
        }
        // 2026-10-30, Prateek's call: "okay sorry i'm back so the it it is
        // clock bathroom sink" ("it's a clogged bathroom sink") gave the name
        // Clock. A word straight before a fixture is describing it.
        if (LOOSE_CUE.test(match[0]) && FIXTURE_AHEAD.test(lower.slice(firstEnd).trimStart())) {
          continue;
        }
        // "it's steadily dripping": an -ly word straight before a verb is
        // describing the problem. Emily, Kelly and Kimberly are names; they
        // are only refused here, in front of an -ing or -ed word.
        if (
          LOOSE_CUE.test(match[0]) &&
          /ly$/.test(match[1] ?? "") &&
          /^\s+[a-z]+(?:ing|ed)\b/.test(lower.slice(firstEnd))
        ) {
          continue;
        }
        // 2026-10-26, a son calling for his mother: "My name is Nathaniel
        // Prempeh ... Her name is Agnes Prempeh", and Grace called him Agnes.
        // Once the caller has given their own name, "her/his/their name is"
        // is someone else's. Not before: answering "What's your name?", one
        // caller was heard as "his name is trevor", and Trevor was him.
        if (
          /\b(?:her|his|their) $/.test(lower.slice(0, at)) &&
          said.some((item) => item.first && !item.loose)
        ) {
          continue;
        }
        // "it's actually prateek" is a correction, said on purpose.
        const loose = LOOSE_CUE.test(match[0]) && !/\b(?:actually|really)\b/.test(match[0]);
        // 2026-10-28/29, Prateek's calls: "my name is petronella elena
        // vasquez" kept only "Petronella Elena". A third name word that ends
        // what they said belongs to the name too.
        // 2026-11-04: the same reasoning holds past a third word, and
        // stopping at one extra word silently halved longer names:
        //   "maria del carmen ruiz"   was saved as "Maria Del"
        //   "jose de la cruz"         was saved as "Jose De"
        //   "peter van der berg"      was saved as "Peter Van"
        // Compound Spanish and Dutch surnames are ordinary here, and the
        // truncated half is a plausible-looking name, so nothing downstream
        // can tell it went wrong: the record is simply filed under the
        // wrong surname.
        //
        // The safety rule that made a third word safe is what makes the
        // rest safe, and it is kept exactly: the extra words must run to
        // the END of what the caller said, so a name can never swallow
        // "...and my sink is leaking". Each word must still pass canBeName,
        // and the whole name is capped so a mis-parse stays small.
        // 2026-11-05: requiring the extra words to END the utterance was
        // too strict. "my name is Harold James Winterbone and my sink is
        // clogged" is how people actually talk, and it lost the surname.
        //
        // Taking name-capable words and STOPPING at the first that is not
        // keeps the same protection for a better reason: "and", "my" and
        // "is" are not names, so "my name is Dana and my sink is leaking"
        // still stops dead at "and" and saves Dana alone.
        // Tokenised WITH digits attached, so "9th" arrives as one token and
        // is rejected whole. Matching letters only would read "9th" as "th"
        // and take it for a name: "I am Robert Chen, 1912 9th avenue west"
        // became "Robert Chen Th".
        const tailWords = second ? (lower.slice(end).match(/[a-z0-9][a-z0-9'-]*/g) ?? []) : [];
        const tail: string[] = [];
        for (const word of tailWords) {
          if (tail.length >= MAX_EXTRA_NAME_WORDS || /\d/.test(word) || !canBeName(word)) {
            break;
          }
          tail.push(word);
        }
        const keepsTail = tail.length > 0 && canBeName(second);
        said.push({
          index,
          at,
          first: match[1] ?? "",
          second: keepsTail ? [second, ...tail].join(" ") : second,
          loose,
        });
      }
    }
    // "first name petronella middle name vasquez last name okonkwo": the
    // middle name is kept with the last, since a record has two name fields.
    const middle = /\bmiddle name(?:\s+is)?\s+([a-z][a-z'-]+)/.exec(lower)?.[1];
    for (const match of lower.matchAll(LAST_NAME_STATEMENT)) {
      const surname = match[1] ?? "";
      said.push({
        index,
        at: match.index ?? 0,
        last: middle && canBeName(middle) && middle !== surname ? `${middle} ${surname}` : surname,
      });
    }
    // The letters are what was spelled on purpose; the word before them is
    // only as good as the hearing. Live test, 2026-10-26: "Nguyen" was heard
    // as "wing n g u y e n".
    const own = OWN_SPELLING.exec(lower.trim());
    const ownLetters = own?.[2]?.replace(/[^a-z]/g, "") ?? "";
    // When the two are alike, though, the word is kept: "it's pemberton p e
    // m p e r t o n" had the word right and one letter misheard.
    // "dash b r i g h t" continues a hyphenated spelling; see spelledNamesIn.
    if (own && ownLetters.length >= 3 && !/^(?:dash|hyphen)$/.test(own[1]!)) {
      const word = own[1]!.replace(/['-]/g, "");
      said.push({
        index,
        at: 0,
        own: likeness(word, ownLetters) >= SAME_NAME_LIKENESS ? own[1]! : ownLetters,
      });
    }
  }
  said.sort((a, b) => a.index - b.index || a.at - b.at);
  let first: string | null = null;
  let last: string | null = null;
  let index = -1;
  // 2026-10-24, Prateek's test call: "my name is marcus william", then a
  // garbled spelling heard as "it's martha ...", then "my name is marcus".
  // Martha cleared the surname, and the notes told Grace "a first name only,
  // no last name". A first name said again gets back the surname it was
  // given with.
  const surnameOf = new Map<string, string>();
  for (const item of said) {
    // 2026-10-26, Prateek's test call: "it's felicity", then, as the next
    // answer, "nguyen n g u y e n". Only Felicity was kept, and Grace closed
    // with "You're all set, Felicity". A word spelled out by its own letters
    // is a name said on purpose: the first name if none is known or it is
    // that one again, otherwise the last name.
    if (item.own !== undefined) {
      if (!canBeName(item.own)) {
        continue;
      }
      if (!first || likeness(item.own, first.toLowerCase()) >= SAME_NAME_LIKENESS) {
        first = capitalize(item.own);
      } else {
        // 2026-11-05: `last` can hold more than one word ("James
        // Winterbone" for a three-word name), and spelling ONE of them
        // used to overwrite the whole field:
        //
        //   "my name is Harold James Winterbone"
        //   "Winterbone, W-I-N-T-E-R-B-O-N-E"  ->  "Harold Winterbone"
        //
        // Spelling a name is what a caller does when they want it right,
        // so losing a part there is the worst possible moment. Only the
        // part that was spelled is replaced.
        const parts: string[] = last ? last.split(" ") : [];
        const at = parts.findIndex(
          (part: string) => likeness(item.own!, part.toLowerCase()) >= SAME_NAME_LIKENESS,
        );
        if (parts.length > 1 && at !== -1) {
          parts[at] = capitalize(item.own);
          last = parts.join(" ");
        } else {
          last = capitalize(item.own);
        }
      }
      index = item.index;
      continue;
    }
    if (item.last !== undefined) {
      // "winter" (from "the last name is winter bond") is the start of the
      // "Winterbone" already given, not a different surname (2026-10-25).
      const cut = last !== null && last.toLowerCase().startsWith(item.last.toLowerCase());
      if (canBeName(item.last) && !cut) {
        last = item.last.split(" ").map(capitalize).join(" ");
        index = item.index;
      }
      continue;
    }
    const name = item.first ?? "";
    if (!canBeName(name)) {
      continue;
    }
    // 2026-10-25, the client's test calls: with "Michael" already given,
    // "i am old", "this is the third time", "i am doing this", "it's huge"
    // and "it's plus one eight seven..." each replaced it, and Grace called
    // him Old, This, Doing This and Huge, and saved the request as "This".
    // After "I am" / "it's" / "this is", a word replaces a name already given
    // only when it answers Grace asking for the name (not for a spelling: the
    // answer to that is letters), or sounds like
    // the first or last name it corrects ("it's vasquez" for "Tasquez").
    if (item.loose && first && askedForName[item.index] !== true) {
      const heard = name.toLowerCase();
      if (likeness(heard, first.toLowerCase()) >= SAME_NAME_LIKENESS) {
        first = capitalize(name);
        index = item.index;
      } else if (last && likeness(heard, last.toLowerCase()) >= SAME_NAME_LIKENESS) {
        last = capitalize(name);
        index = item.index;
      }
      continue;
    }
    const second =
      item.second && canBeName(item.second)
        ? item.second.split(" ").map(capitalize).join(" ")
        : null;
    // 2026-10-26, Prateek's test call: asked "is your name Walter Pempert?",
    // he said "it's pemberton p e m p e r t o n", and Grace closed with
    // "You're all set, Pemperton". One word that is the last name, not the
    // first, corrects the last name only.
    if (
      !second &&
      first &&
      last &&
      likeness(name.toLowerCase(), last.toLowerCase()) >= SAME_NAME_LIKENESS &&
      likeness(name.toLowerCase(), first.toLowerCase()) < SAME_NAME_LIKENESS
    ) {
      last = capitalize(name);
      index = item.index;
      continue;
    }
    if (second) {
      last = second;
      surnameOf.set(name.toLowerCase(), second);
    } else if (first?.toLowerCase() !== name.toLowerCase()) {
      last = surnameOf.get(name.toLowerCase()) ?? null;
    }
    first = capitalize(name);
    index = item.index;
  }
  return first ? { value: last ? `${first} ${last}` : first, index } : null;
}

/**
 * 2026-10-26, real-model QA: "Beverly Hills, California" and "Portland,
 * Oregon", each said in answer to "can I get your name?", became the names
 * "Beverly Hills" and "Portland Oregon". An answer naming a place is not a
 * name.
 */
const PLACE_WORDS = new Set([
  "hills",
  "beach",
  "heights",
  "springs",
  "valley",
  "county",
  "city",
  "island",
  "seattle",
  "tacoma",
  "bellevue",
  "washington",
  "oregon",
  "california",
  "florida",
  "texas",
  "idaho",
  "nevada",
  "arizona",
  "colorado",
  "utah",
  "montana",
  "alaska",
  "hawaii",
  "portland",
  "spokane",
  "vancouver",
  "miami",
]);

/**
 * 2026-10-26, the client's test scripts: "Lydia Fenwick, F E N W I C K." A
 * full name, then the letters of its last word, with no "my name is". The
 * letters alone were taken as the whole name, so Grace said "Got it,
 * Fenwick" and Lydia was lost. Two name words straight before a spelling of
 * the second one are the caller's full name; for a hyphenated last name
 * ("Okafor-Bright, O K A F O R, dash, B R I G H T") the letters spell its
 * first part.
 */
/**
 * 2026-10-29, Prateek's call: "well it's winter borne p u r n e ... and
 * street name is deliridge bay p e l r i t g e way". The street's letters
 * became his last name ("Purne Pelritge") and were saved. Letters spelled
 * after a street word, with no "name" in between, spell the street.
 */
const STREET_NAME_SPELLING = /\bstreet name\b[^.]*?(?:\b[a-z]\b[\s,-]*){3,}/gi;
const STREET_SPELLING =
  /\b(?:street|avenue|road|drive|boulevard|address)\b(?:(?!\bname\b)[^.])*?(?:\b[a-z]\b[\s,-]*){3,}/gi;

function withoutStreetSpellings(text: string): string {
  return text.replace(STREET_NAME_SPELLING, " . ").replace(STREET_SPELLING, " . ");
}

/** See the Round 4 script 9 comment in buildCallNotes. */
function firstNameBeforeHyphenated(
  texts: readonly string[],
  firstPart: string,
  secondPart: string,
): string | null {
  const said = new RegExp(`(?:^|[^a-z'])([a-z][a-z']+)\\s+${firstPart}[\\s-]+${secondPart}\\b`);
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const lower = (texts[i] ?? "").toLowerCase();
    if (!/\b(?:dash|hyphen)\b/.test(lower)) {
      continue;
    }
    const first = said.exec(lower)?.[1];
    if (first && first !== firstPart && canBeName(first) && !PLACE_WORDS.has(first)) {
      return first;
    }
  }
  return null;
}

/** The whole utterance is one word and its letters: "nguyen n g u y e n", "it's pemberton p e m p e r t o n". */
const OWN_SPELLING =
  /^(?:(?:it'?s|its|it is|and|so|yeah|yes|my last name is|last name is|the last name is|my surname is|surname is)\s+)*([a-z][a-z'-]+)\s*,?\s+((?:[a-z][\s,]+)+[a-z])\s*[.!?]?$/;

const NAME_THEN_SPELLING =
  /(?:^|[.!?,:;]\s*)([a-z][a-z'-]+)\s+([a-z][a-z'-]+)\s*,?\s+((?:[a-z][\s,]+)+[a-z])(?![a-z])/g;

/**
 * QA round5-02: "Leopold Nakamura-Fitch. Nakamura, N A K A M U R A, dash,
 * Fitch, F I T C H." volunteered while Grace asked something else. A full
 * name said first, then letter runs that each spell a part of it exactly, is
 * the name: nobody spells out a name that is not theirs. Every run must
 * match, so stray letters elsewhere in the breath keep this from firing.
 */
const STATED_FULL_NAME = /(?:^|[.!?]\s+)([a-z][a-z'-]+)\s+([a-z][a-z'-]+)\s*[.,]/g;
const LETTER_RUN = /(?:^|[^a-z])((?:[a-z][\s,]+){2,}[a-z])(?![a-z])/g;

function nameThenSpelledParts(texts: readonly string[]): string | null {
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const text = (texts[i] ?? "").toLowerCase();
    const runs = [...text.matchAll(LETTER_RUN)].map((m) => m[1]!.replace(/[^a-z]/g, ""));
    if (runs.length === 0) {
      continue;
    }
    for (const match of text.matchAll(STATED_FULL_NAME)) {
      const [first, last] = [match[1]!, match[2]!];
      const parts = [first, ...last.split("-")].filter(Boolean);
      if (
        canBeName(first) &&
        canBeName(last.replace(/-/g, "")) &&
        !PLACE_WORDS.has(first) &&
        !PLACE_WORDS.has(last) &&
        runs.every((run) => parts.includes(run)) &&
        runs.some((run) => last.split("-").includes(run))
      ) {
        return `${capitalize(first)} ${last.split("-").map(capitalize).join("-")}`;
      }
    }
  }
  return null;
}

function nameBeforeItsSpelling(texts: readonly string[]): string | null {
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    let found: string | null = null;
    for (const match of (texts[i] ?? "").toLowerCase().matchAll(NAME_THEN_SPELLING)) {
      const [first, last, letters] = [match[1]!, match[2]!, match[3]!.replace(/[^a-z]/g, "")];
      if (
        // "okaforbright o k a f o r dash b r i g h t": a hyphenated name heard
        // as one word, spelled in parts (live test, 2026-10-26).
        (letters === last.replace(/-/g, "") ||
          letters === last.split("-")[0] ||
          (letters.length >= 3 && last.replace(/-/g, "").startsWith(letters))) &&
        canBeName(first) &&
        canBeName(last.replace(/-/g, "")) &&
        !PLACE_WORDS.has(first) &&
        !PLACE_WORDS.has(last)
      ) {
        found = `${capitalize(first)} ${last.split("-").map(capitalize).join("-")}`;
      }
    }
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * Live test, 2026-10-26: asked for the name, "desmond aquafor bright o k a f o
 * r" (a hyphenated last name, the middle of it misheard). Grace said "Got it,
 * Okafor" and Desmond was lost. In an answer to the name question, a name
 * word opening the reply before the letters is the first name, and the
 * letters are the last name.
 */
const FIRST_THEN_SPELLING =
  /^(?:(?:my name is|my name's|name is|it's|its|it is|i'm|i am|this is|yes|yeah|so|um|uh)\s+)*([a-z][a-z'-]+)\s+(?:[a-z'-]{2,}\s+){1,3}((?:[a-z]\s+){2,}[a-z])\s*[.!?]?$/;

function firstNameBeforeSpelling(answers: ReadonlyArray<{ text: string }>): string | null {
  for (let i = answers.length - 1; i >= 0; i -= 1) {
    const match = FIRST_THEN_SPELLING.exec((answers[i]?.text ?? "").toLowerCase().trim());
    if (!match) {
      continue;
    }
    const first = match[1]!;
    const letters = match[2]!.replace(/[^a-z]/g, "");
    if (
      canBeName(first) &&
      !PLACE_WORDS.has(first) &&
      likeness(first, letters) < SAME_NAME_LIKENESS
    ) {
      return `${capitalize(first)} ${capitalize(letters)}`;
    }
  }
  return null;
}

function answeredName(turns: ReadonlyArray<{ speaker: string; text: string }>): string | null {
  let found: string | null = null;
  for (let i = 1; i < turns.length; i += 1) {
    const asked = turns[i - 1];
    const answer = turns[i];
    if (
      asked?.speaker !== "agent" ||
      answer?.speaker !== "caller" ||
      !NAME_QUESTION.test(asked.text)
    ) {
      continue;
    }
    const words = answer.text
      .toLowerCase()
      .replace(/\b([a-z']+)(?:[\s,.]+\1\b)+/g, "$1")
      .replace(/^(it's|its|it is|i'm|im|yeah|yes|sure|oh|uh|um)[, ]+/g, "")
      .replace(/[^a-z\s'-]/g, " ")
      .split(/\s+/)
      .filter(Boolean);
    // The whole answer is checked against FIXTURE as well as each word,
    // because a fixture can be two words: "sump pump" passed a per-word
    // check and was saved as the caller's name (2026-10-22).
    const whole = words.join(" ");
    if (
      words.length >= 1 &&
      words.length <= 3 &&
      words.every((word) => canBeName(word)) &&
      !words.some((word) => PLACE_WORDS.has(word)) &&
      !new RegExp(FIXTURE.source, "i").test(whole)
    ) {
      found = words.map(capitalize).join(" ");
    }
  }
  return found;
}

/**
 * 2026-10-14 AWS test call, and the reason this note exists:
 *
 *   caller: "one one four five zero five two zero four avenue east"
 *   Grace:  "I'll read it back as you gave it: 1-1-4-5-0-5-2-0-4 Avenue East"
 *   caller: "well it's one four five zero five"
 *   Grace:  "Is the house number 1-4-5-0-5-2-0-4?"
 *   Grace:  "Sorry, I'm still not sure of the house number."
 *
 * The call ended there with no address and no lead. A run that long is a
 * house number and a numbered street said without a pause, and the parser
 * deliberately refuses to split it rather than invent an address
 * (service-area.ts documents that choice). But nothing TOLD the model that,
 * so with no address in the notes it filled the silence by reading nine
 * digits back as a house number, twice, which is how the caller ended up
 * correcting a number that was never a number.
 *
 * So the refusal is now said out loud. The model gets the run, the fact
 * that it cannot be a house number, and the one question to ask.
 */
const HOUSE_NUMBER_MAX_DIGITS = 5;

function overlongHouseNumber(callerTexts: readonly string[]): string | undefined {
  const streetWord = new RegExp(`\\b(?:${[...STREET_SUFFIXES].join("|")})\\b`, "i");
  for (let i = callerTexts.length - 1; i >= 0; i -= 1) {
    const text = collapseSpokenDigits(withoutFillerAfterNumbers(callerTexts[i] ?? ""));
    const match = new RegExp(`\\b(\\d{${HOUSE_NUMBER_MAX_DIGITS + 1},})\\b`).exec(text);
    if (match && streetWord.test(text.slice(match.index + match[1]!.length))) {
      return match[1];
    }
  }
  return undefined;
}

function lastStreet(callerTexts: readonly string[]): string | null {
  let correction: { to: string; from: string } | null = null;
  for (let i = callerTexts.length - 1; i >= 0; i -= 1) {
    correction ??= houseNumberCorrection(callerTexts[i] ?? "");
    // The utterance on its own, then joined with the one before it, because
    // an address often arrives as "3810" and then "248th place south".
    const candidates = [
      callerTexts[i] ?? "",
      renamedStreet(callerTexts[i - 1] ?? "", callerTexts[i] ?? ""),
      // A ZIP ending the utterance before is not this one's house number:
      // "... nine eight one zero three", then "it's near pine street", read
      // as "98103 near pine street" (2026-10-26).
      endsWithZip(callerTexts[i - 1] ?? "")
        ? ""
        : `${callerTexts[i - 1] ?? ""} ${callerTexts[i] ?? ""}`,
      numberedStreetAfterHouse(callerTexts[i - 1] ?? "", callerTexts[i] ?? ""),
    ];
    for (const candidate of candidates) {
      const street = streetIn(candidate);
      if (street) {
        const [house, ...rest] = street.split(" ");
        const corrected =
          correction && house === correction.from ? [correction.to, ...rest].join(" ") : street;
        return withLaterUnit(corrected, callerTexts.slice(i + 1));
      }
    }
  }
  return null;
}

function endsWithZip(text: string): boolean {
  return /\b9[89]\d{3}\s*[.!?]?\s*$/.test(collapseSpokenDigits(text.toLowerCase()));
}

/**
 * 2026-10-26, Prateek's test call: "seven seven three three pinwood avenue
 * north ... nine eight one zero three", then, asked to spell the street,
 * "okay it's greenwood avenue north". A street name with no number, straight
 * after a full address, renames that street and keeps its house number.
 */
function renamedStreet(before: string, now: string): string {
  const earlier = streetIn(before);
  const cleaned = now
    .toLowerCase()
    .replace(
      /^(?:(?:okay|ok|no|yes|yeah|so|sorry|oh|actually|it'?s|its|it is|the street is|street is|the street name is)[\s,]+)+/,
      "",
    )
    // 2026-10-30, Prateek's call: "it's not greeny avenue it's finney finney
    // avenue". The wrong name comes first and the right one follows, often
    // said twice.
    .replace(/^not\s+(?:[a-z]+\s+){1,3}?(?:it'?s|its|it is|but)\s+/, "")
    .replace(/\b([a-z]+)\s+\1\b/g, "$1")
    .trim();
  if (
    !earlier ||
    /\d/.test(collapseSpokenDigits(cleaned)) ||
    /^(?:near|by|off|across|behind|next|on|at|between|corner|close)\b/.test(cleaned)
  ) {
    return "";
  }
  const house = earlier.split(" ")[0]!;
  let street = streetIn(`${house} ${cleaned}`);
  // "finney avenue" for "greeny avenue north" keeps the north.
  const direction = earlier.split(" ").at(-1)!;
  if (street && DIRECTIONS.has(direction) && !DIRECTIONS.has(street.split(" ").at(-1)!)) {
    street = `${street} ${direction}`;
  }
  return street && street !== earlier ? street : "";
}

/**
 * 2026-10-25, replaying every recorded call: "well fifty three one two", then
 * "one hundred fifty six drive northeast". Joined, the two numbers run into
 * one (5312156) and no street parses; alone, "156 drive" has no name. When
 * one utterance is only a house number and the next opens with a number
 * straight before a street type, that number is the street's: "5312 156th
 * drive northeast".
 */
function numberedStreetAfterHouse(before: string, now: string): string {
  const house = collapseSpokenDigits(before.toLowerCase())
    .replace(/\b(?:well|so|um|uh|okay|ok|it'?s|its|it is|the address is|my address is)\b/g, " ")
    .trim();
  const street = collapseSpokenDigits(now.toLowerCase()).trim();
  const number = street.match(/^(\d{1,3})\s+([a-z]+)\b(.*)$/);
  if (!/^\d{3,6}$/.test(house) || !number || !STREET_SUFFIXES.has(number[2]!)) {
    return "";
  }
  const n = Number(number[1]);
  const ending = n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${house} ${n}${ending} ${number[2]}${number[3]}`;
}

/**
 * 2026-10-23, test call through the live pipeline: Grace read back "1-2-1-5
 * North Ninety Second Street", the caller said "no sorry it's twelve fifty
 * not twelve fifteen", and the notes kept 1215, so Grace asked "what's the
 * correct house number, then?", the number she had just been given. "X not
 * Y", where Y is the house number on file, replaces it. Only this order:
 * "not twelve fifteen, twelve fifty" runs the two numbers together.
 */
const HOUSE_NUMBER_CORRECTION = /\b(\d{1,6})\s*,?\s+not\s+(\d{1,6})\b/;
/**
 * 2026-10-30, Prateek's call: "it's not eight three one two it's three three
 * one two". The notes kept 8312, Grace read 8312 back again, and 8312 was
 * saved. The other order is safe when a word stands between the two numbers.
 */
const HOUSE_NUMBER_CORRECTION_NOT_FIRST =
  /\bnot\s+(\d{1,6})\s*,?\s+(?:it'?s|its|it is|but|it should be|should be|that'?s)\s+(\d{1,6})\b/;

function houseNumberCorrection(text: string): { to: string; from: string } | null {
  const collapsed = collapseSpokenDigits(text.toLowerCase());
  const match = collapsed.match(HOUSE_NUMBER_CORRECTION);
  if (match?.[1] && match[2] && match[1] !== match[2]) {
    return { to: match[1], from: match[2] };
  }
  const notFirst = collapsed.match(HOUSE_NUMBER_CORRECTION_NOT_FIRST);
  return notFirst?.[1] && notFirst[2] && notFirst[1] !== notFirst[2]
    ? { to: notFirst[2], from: notFirst[1] }
    : null;
}

/**
 * 2026-10-23 client call: "...westlake avenue unit four", then, a turn later,
 * "it's four twelve unit four twelve". The street came from the first
 * utterance, so the unit stayed "4" and the lead was saved as unit 4 of a
 * building where the caller lives in 412. A unit said after the street is
 * the newer word on it.
 */
function withLaterUnit(street: string, laterTexts: readonly string[]): string {
  for (let i = laterTexts.length - 1; i >= 0; i -= 1) {
    const tokens = collapseSpokenDigits(laterTexts[i] ?? "")
      .replace(/[^a-z0-9\s-]/g, " ")
      .split(/\s+/)
      .filter(Boolean);
    for (let at = tokens.length - 2; at >= 0; at -= 1) {
      const value = tokens[at + 1] ?? "";
      if (UNIT_WORDS.has(tokens[at] ?? "") && /^[a-z0-9]{1,5}$/.test(value) && /\d/.test(value)) {
        const current = unitIn(street);
        const unit = `${tokens[at]} ${value}`;
        return current ? street.replace(current, unit) : `${street} ${unit}`;
      }
    }
  }
  return street;
}

const DIRECTIONS = new Set([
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

const NOT_A_STREET_NAME = new Set(["the", "a", "an", "is", "my", "name", "and", "it", "its", "by"]);
const CORRECTION_WORDS = new Set(["not", "no", "or"]);

function streetIn(text: string): string | null {
  // 2026-10-23 client call: "one seven four eight and it's / westlake avenue"
  // was saved as the street "1748 and it s westlake avenue". Apostrophes close
  // up ("it's" is one word), and words that only join the caller's sentence
  // together are not part of a street name.
  const tokens = withoutFillerAfterNumbers(collapseSpokenDigits(text.replace(/[’']/g, "")))
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  let found: string | null = null;
  for (let house = 0; house < tokens.length; house += 1) {
    // No house number starts with 0: "oh by the way" became "0 by the way".
    if (!/^[1-9]\d{0,5}$/.test(tokens[house] ?? "")) {
      continue;
    }
    for (let suffix = house + 1; suffix <= house + 5 && suffix < tokens.length; suffix += 1) {
      if (!STREET_SUFFIXES.has(tokens[suffix] ?? "")) {
        continue;
      }
      if (suffix === house + 1 && !DIRECTIONS.has(tokens[house + 1] ?? "")) {
        // "1912 avenue" has no street name; keep looking.
        continue;
      }
      // 2026-10-23, Akash's test call: "seattle washington nine eight zero
      // two one" then "well the street name is sixty street" became the
      // street "98021 the street": the ZIP as a house number, "the" as the
      // name. Grace read it back as an address and saved it.
      if (tokens.slice(house + 1, suffix).every((word) => NOT_A_STREET_NAME.has(word))) {
        continue;
      }
      // "two oh four not two oh four six two oh four fifteenth avenue": a
      // correction, not one street (2026-10-25, replaying every call).
      if (tokens.slice(house + 1, suffix).some((word) => CORRECTION_WORDS.has(word))) {
        continue;
      }
      let end = suffix;
      while (end + 1 < tokens.length && DIRECTIONS.has(tokens[end + 1] ?? "")) {
        end += 1;
      }
      // 2026-10-22, reading a whole simulated call's notes: "actually it's
      // 4512 maple street apartment b" parsed as "4512 maple street" and the
      // apartment was dropped -- from the notes, and so from the address the
      // model saves. A unit is not a decoration on an address; for half the
      // callers in a city it IS the address. Absorbed here, after the street
      // type and any direction, so the one place that reads addresses keeps
      // it for every caller of this module.
      end = absorbUnit(tokens, end);
      found = tokens.slice(house, end + 1).join(" ");
      break;
    }
  }
  return found ?? streetBeforeZip(tokens);
}

/**
 * 2026-10-25, the client's test calls: "five one four west main nine eight
 * three seven one washington" and "five four zero seven southford port
 * seattle nine eight one one eight" were read back and confirmed, but have
 * no street type, so the notes never held a street and Grace asked for the
 * address again and again ("i already gave you the address ... look back
 * into your memory"). A house number of three or more digits and one to four
 * words straight before a five-digit ZIP is a street too, less any city or
 * state at its end ("3 kids 98101" is not).
 */
const LOCALITY_WORDS = new Set([
  "seattle",
  "washington",
  "wa",
  "tacoma",
  "bellevue",
  "kent",
  "renton",
  "everett",
  "kirkland",
  "redmond",
  "bothell",
  "auburn",
  "burien",
  "lynnwood",
  "shoreline",
  "issaquah",
  "sammamish",
  "puyallup",
  "lakewood",
  "edmonds",
]);

/** "98103 not 98101" is a ZIP being corrected, not "98103 Not" street. */
const NEVER_IN_A_STREET = new Set([
  ...NOT_A_STREET_NAME,
  "not",
  "no",
  "or",
  "but",
  "was",
  "zip",
  "code",
  "number",
  "phone",
  "call",
  "me",
  "at",
]);

function streetBeforeZip(tokens: readonly string[]): string | null {
  let found: string | null = null;
  for (let house = 0; house < tokens.length; house += 1) {
    if (!/^[1-9]\d{2,5}$/.test(tokens[house] ?? "")) {
      continue;
    }
    let end = house + 1;
    while (end < tokens.length && end - house <= 5 && /^[a-z][a-z-]*$/.test(tokens[end] ?? "")) {
      end += 1;
    }
    if (!/^\d{5}$/.test(tokens[end] ?? "")) {
      continue;
    }
    const words = tokens.slice(house + 1, end);
    while (words.length > 0 && LOCALITY_WORDS.has(words.at(-1)!)) {
      words.pop();
    }
    // "92208 ave" is a street type with no name.
    const named = words.some((w) => !STREET_SUFFIXES.has(w) && !DIRECTIONS.has(w));
    if (named && words.length <= 4 && !words.some((w) => NEVER_IN_A_STREET.has(w))) {
      found = [tokens[house], ...words].join(" ");
    }
  }
  return found;
}

const UNIT_WORDS = new Set([
  "apartment",
  "apt",
  "unit",
  "suite",
  "ste",
  "floor",
  "fl",
  "building",
  "bldg",
  "lot",
  "space",
  "room",
  "rm",
  "trailer",
]);

/** The "apartment b" / "unit 304" tail of a parsed street, or null when it has none. */

function unitIn(street: string): string | null {
  const tokens = street.split(" ");
  for (let index = 0; index < tokens.length - 1; index += 1) {
    if (UNIT_WORDS.has(tokens[index] ?? "")) {
      return `${tokens[index]} ${tokens[index + 1]}`;
    }
  }
  return null;
}

/** Extends the end index over a trailing "apartment b" / "unit 304" / "suite 12a", or leaves it alone. */
function absorbUnit(tokens: readonly string[], end: number): number {
  const word = tokens[end + 1] ?? "";
  const value = tokens[end + 2] ?? "";
  if (!UNIT_WORDS.has(word)) {
    return end;
  }
  // A unit designator with nothing after it ("...street apartment") is the
  // caller mid-sentence, not a unit; keep the street as it stands.
  return /^[a-z0-9]{1,5}$/.test(value) ? end + 2 : end;
}

function lastZip(callerTexts: readonly string[]): string | null {
  for (let i = callerTexts.length - 1; i >= 0; i -= 1) {
    const text = collapseSpokenDigits(callerTexts[i] ?? "");
    const saidZip = /\b(zip|postal)\b/.test(text);
    const matches = [
      ...text.matchAll(
        /(?<!\d)(\d{5})(?!\d)(?!\s+[a-z]+\s+(st|street|ave|avenue|rd|road|way|blvd|dr|drive|ln|lane|pl|place|ct|court)\b)/g,
      ),
    ];
    for (let j = matches.length - 1; j >= 0; j -= 1) {
      const zip = matches[j]?.[1];
      if (zip && (saidZip || /^9[89]/.test(zip))) {
        return zip;
      }
    }
  }
  return null;
}

function propertyType(callerTexts: readonly string[]): "home" | "business" | null {
  for (let i = callerTexts.length - 1; i >= 0; i -= 1) {
    const text = callerTexts[i] ?? "";
    const home = HOME_WORDS.test(text);
    const business = BUSINESS_WORDS.test(text);
    if (home !== business) {
      return home ? "home" : "business";
    }
  }
  return null;
}

function lastMatch(callerTexts: readonly string[], pattern: RegExp): string | null {
  for (let i = callerTexts.length - 1; i >= 0; i -= 1) {
    const matches = [...(callerTexts[i] ?? "").toLowerCase().matchAll(pattern)];
    const last = matches.at(-1)?.[0];
    if (last) {
      return last;
    }
  }
  return null;
}

function capitalize(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** Our own readback output: hyphenated digits beside a street word. Nothing a caller says looks like this. */
function readBackAnAddress(agentText: string): boolean {
  return (
    /\d-\d/.test(agentText) &&
    /\b(street|st|avenue|ave|road|rd|drive|dr|lane|ln|way|place|pl|court|ct|boulevard|blvd|circle|cir|terrace|ter|parkway|pkwy|highway|hwy)\b/i.test(
      agentText,
    )
  );
}

/** "my address is wrong", "that's not the street" — a dispute stated in words, at any point in the call. */
const ADDRESS_DISPUTED =
  /\b(wrong|not|isn'?t|aren'?t|different|incorrect|changed)\b[^.?!]{0,30}\b(address|street|house number|zip|zipcode)\b|\b(address|street|house number|zip|zipcode)\b[^.?!]{0,30}\b(is|was|isn'?t|not)\b[^.?!]{0,20}\b(wrong|right|correct|different|incorrect|changed|that)\b/i;

/** A bare "no" opening the reply to a readback. */
const OPENING_NEGATION = /^\s*(no|nope|nah|wrong|that'?s not|thats not|i said|i didn'?t say)\b/i;

/** "No hot water", "no rush", "no idea" — a negation that starts a fact, not a correction. */
const NEGATION_OF_SOMETHING_ELSE =
  /^\s*(no|nope|nah)\b[\s,]*(hot|cold|warm|water|heat|pressure|rush|hurry|problem|worries|one|body|idea|clue|leak|damage|thanks|thank)\b/i;

const DISPUTE_MAX_WORDS = 10;

/**
 * 2026-10-26, Prateek's test call: asked to repeat his address, Grace read it
 * back and ended with "Is there anything else I can help with today?". His
 * "no thanks" answered that, and Grace asked which part of the address needed
 * correcting. A "no" answers the LAST question in the reply.
 */
const ASKED_SOMETHING_ELSE =
  /\b(anything else|something else|anything more|any other|other questions?|more questions?)\b/i;

function lastQuestionIn(reply: string): string {
  return (
    reply
      .split(/(?<=[.!?])\s+/)
      .filter((sentence) => sentence.trim().endsWith("?"))
      .at(-1) ?? ""
  );
}

/**
 * 2026-10-22 tester call: "I kept saying that address is something else but
 * it didn't pay attention to it and kept on moving like you are all set."
 *
 * `addressReadbackNote` below already handles a correction, but only one
 * that arrives as a WHOLE parseable address (house number, name and street
 * type). Real corrections rarely do: "no, it's Maple, not Main", "I said
 * four five one two", "that's not my address". None of those parse, so no
 * note fired at all — and the call notes still carried the OLD street under
 * "never ask again for anything listed here", which is an instruction to do
 * exactly what the caller was complaining about.
 *
 * Two shapes count, both narrow on purpose. A dispute said in words
 * ("my address is wrong") at any point; or a short reply opening with a
 * plain negation immediately after Grace read an address back, where there
 * is nothing else it could be about. Negations that open an ordinary fact
 * ("no hot water") are excluded by name, since that is the false positive
 * that would cost a caller a re-asked address they had already given.
 */
export function addressDisputeNote(
  callerTexts: readonly string[],
  agentTexts: readonly string[],
): string | null {
  const latest = (callerTexts.at(-1) ?? "").trim();
  if (!latest) {
    return null;
  }
  // The new house number is already in the notes (see lastStreet); asking
  // for it again is asking for what the caller just said.
  const correction = houseNumberCorrection(latest);
  const before = lastStreet(callerTexts.slice(0, -1));
  if (correction && before?.split(" ")[0] === correction.from) {
    return (
      `[The caller corrected the house number: it is ${correction.to}, not ${correction.from}. ` +
      "The street in the call notes above already has the corrected number. Your whole reply: " +
      "read that street address back once, the house number digit by digit, and ask if that's " +
      "right. Do not ask for the house number again.]"
    );
  }
  const disputedInWords = ADDRESS_DISPUTED.test(latest);
  const negatedAReadback =
    OPENING_NEGATION.test(latest) &&
    !NEGATION_OF_SOMETHING_ELSE.test(latest) &&
    latest.split(/\s+/).length <= DISPUTE_MAX_WORDS &&
    readBackAnAddress(agentTexts.at(-1) ?? "") &&
    !ASKED_SOMETHING_ELSE.test(lastQuestionIn(agentTexts.at(-1) ?? ""));
  if (!disputedInWords && !negatedAReadback) {
    return null;
  }
  // 2026-10-25, the client: the closing line read back his name AND address,
  // he said "no", and Grace asked "is it the house number, street name, or
  // the ZIP?". It was the name. A bare "no" to both asks which one.
  if (!disputedInWords && SPELLED_IN_A_READBACK.test(agentTexts.at(-1) ?? "")) {
    return (
      "[The caller says something you just read back is wrong, and you read back both their name " +
      "and their address. Your whole reply: ask which one needs fixing, the name or the address, " +
      "in one short question.]"
    );
  }
  return (
    "[The caller is telling you the service address is wrong. The street in the call notes above " +
    "is NOT confirmed: ignore it. Your whole reply: ask for the one part they are correcting " +
    "(house number, or street name, or ZIP) in one short question. Do not move on, do not close " +
    "the call, and do not say they are all set until they have confirmed the corrected address.]"
  );
}

/** "D-O-N-A-L-D": a name spelled out in Grace's own reply. */
const SPELLED_IN_A_READBACK = /\b[A-Z](?:-[A-Z]){2,}\b/;

/** "that's not my name", "you got my name wrong", "wrong name". */
const NAME_DISPUTED =
  /\b(?:not|isn'?t|wasn'?t)\s+my\s+(?:first\s+|last\s+)?name\b|\bwrong\s+name\b|\bmy\s+name\s+(?:is\s+not|isn'?t|is\s+wrong)\b|\b(?:got|have|said|heard|saying|spelled|spelling|spell)\s+my\s+name\s+wrong\b|\bmispronounc/i;

/**
 * 2026-10-23, tester call: "My name is Yash", transcribed as "Josh". The
 * caller corrected it and it was transcribed as "Josh" again, so every
 * correction by voice only repeated the mistake, and the notes kept handing
 * Grace "Josh" with "never ask again for anything listed here".
 *
 * When the caller says the name is wrong, either in words ("that's not my
 * name") or by negating the very name in the notes ("no, not Josh"), the one
 * way out that does not depend on hearing the name again is the letters.
 * Skipped when this same reply already spells it, since that IS the fix.
 */
/**
 * 2026-12-01 test call: read back as "Amur Deep Singh", the caller said "no
 * my name is a m a r d double e p s i n g h". Grace answered "Amardeep Singh,
 * A-M-A-R-D-E-E-P-S-I-N-G-H. What's the service address?": no sorry, the two
 * names run together, and on to the next question. A correction with the
 * letters gets an apology and one clear readback to confirm.
 */
export function nameSpelledCorrectionNote(callerTexts: readonly string[]): string | null {
  const latest = (callerTexts.at(-1) ?? "").trim().toLowerCase();
  if (!/^(?:no|nope|not|wrong|actually|sorry|it'?s not)\b/.test(latest) || !/\bname\b/.test(latest)) {
    return null;
  }
  if (spelledWordsIn(latest, true).length === 0) {
    return null;
  }
  return (
    "[The caller corrected their name and spelled it. Your whole reply: \"Sorry about that.\" then " +
    "the name from the call notes once, spelling the first name and then the last name as two " +
    "separate groups of letters, and ask if that is right. Nothing else.]"
  );
}

export function nameDisputeNote(
  callerTexts: readonly string[],
  notedFirstName: string | null,
): string | null {
  const latest = (callerTexts.at(-1) ?? "").trim();
  if (!latest || spelledWordsIn(latest, true).length > 0) {
    return null;
  }
  const negatedTheNotedName =
    notedFirstName !== null &&
    new RegExp(
      `\\b(?:not|isn'?t|wasn'?t)\\s+${notedFirstName.toLowerCase().replace(/[^a-z'-]/g, "")}\\b`,
      "i",
    ).test(latest);
  if (!NAME_DISPUTED.test(latest) && !negatedTheNotedName) {
    return null;
  }
  return (
    "[The caller is telling you their name is wrong. The name in the call notes above is NOT " +
    "confirmed: ignore it and do not say it again. Your whole reply: a short sorry, then ask them " +
    "to spell their first name letter by letter. Use exactly the letters they give, never a " +
    "familiar-sounding name instead.]"
  );
}

/**
 * 2026-10-23, tester (Yash): "it is better than before but still grace
 * assumes the spelling. If a customer repeats their name we can get grace to
 * ask if she can repeat the name's alphabet." A caller who says their name a
 * second time, without spelling it, is usually saying it again because it
 * was misheard; saying it a third time will not help, the letters will.
 * Not when they are changing it (nameUpdateNote), already spelling it, or
 * Grace has already asked for a spelling.
 */
export function nameRepeatedNote(
  callerTexts: readonly string[],
  agentTexts: readonly string[],
  notedName: string | null = null,
): string | null {
  const latest = (callerTexts.at(-1) ?? "").trim();
  if (!latest || NAME_UPDATE.test(latest) || spelledWordsIn(latest, true).length > 0) {
    return null;
  }
  if (agentTexts.some((text) => /\bspell\b/i.test(text))) {
    return null;
  }
  const now = statedNameAt([latest]);
  const before = statedNameAt(callerTexts.slice(0, -1));
  if (!now || !before) {
    return saidTheNameAgainUnasked(callerTexts, agentTexts, notedName) ? NAME_REPEATED : null;
  }
  // "my name is akash" then "it's akash kumar" is the last name arriving,
  // not the name being misheard.
  const [nowFirst, ...nowRest] = now.value.toLowerCase().split(/\s+/);
  const [beforeFirst, ...beforeRest] = before.value.toLowerCase().split(/\s+/);
  // 2026-10-25: "it's vasquez" (fixing the surname) and "it's wiki patrick
  // ..." are not the name said again. After a loose "it's" / "I'm", only the
  // same first name is a repeat; see statedNameAt.
  if (!STRONG_NAME_CUE.test(latest) && nowFirst !== beforeFirst) {
    return null;
  }
  if (nowFirst === beforeFirst && nowRest.join(" ") !== beforeRest.join(" ")) {
    return null;
  }
  return NAME_REPEATED;
}

const STRONG_NAME_CUE =
  /\b(?:my name is|my name's|name is|my first name is|first name is|call me|i go by|it'?s actually|it is actually)\b/i;

const NAME_REPEATED =
  "[The caller has said their name again, so it may have been misheard. Your whole reply: " +
  "ask them to spell their first name, letter by letter. Then use exactly the letters they " +
  "give, never a familiar-sounding name instead.]";

/**
 * 2026-10-23, test call through the live pipeline: "yash patel" answered the
 * name question, then "yash patel" again when Grace asked for the street.
 * Neither has a cue ("my name is"), so the check above never saw a name, and
 * Grace asked for the address again. A bare name said again, when Grace had
 * not asked for it, is the same signal.
 *
 * 2026-10-25, the same test run again: "yes it's" / "sarah miller" (one
 * answer split in two) was taken for a repeat, and Grace asked her to spell a
 * name she had said once. Said AGAIN means an earlier caller line was the same
 * name. And it must be a name: the notes have it, or Grace already said it
 * back ("Thanks, Yash"), which also covers a first "yash patel" given in
 * answer to a different question.
 */
function saidTheNameAgainUnasked(
  callerTexts: readonly string[],
  agentTexts: readonly string[],
  notedName: string | null,
): boolean {
  if (NAME_QUESTION.test(agentTexts.at(-1) ?? "")) {
    return false;
  }
  const bare = (text: string): string =>
    withoutAccents(text)
      .toLowerCase()
      .replace(/[^a-z\s'-]/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .join(" ");
  const latest = bare(callerTexts.at(-1) ?? "");
  const words = latest.split(" ").filter(Boolean);
  if (words.length === 0 || words.length > 3 || !words.every(canBeName)) {
    return false;
  }
  if (!callerTexts.slice(0, -1).some((text) => bare(text) === latest)) {
    return false;
  }
  const first = words[0]!;
  return (
    (notedName !== null && bare(notedName) === latest) ||
    // As a person is addressed ("Thanks, Yash"), not an answer echoed back:
    // "Button, is that B-U-T-T-O-N?" was a street name said twice.
    agentTexts.some((text) =>
      new RegExp(
        `\\b(?:thanks|thank you|got it|okay|ok|great|perfect|nice to meet you|hi|hello)[,!.]?\\s+${first}\\b`,
        "i",
      ).test(withoutAccents(text)),
    )
  );
}

/** The caller wants the name changed: "i want to change my name", "the name is wrong". */
const NAME_CHANGE_REQUEST =
  /\b(?:update|change|correct|fix|edit)\s+(?:my|the)\s+(?:full\s+|first\s+|last\s+)?name\b|\bname\s+(?:is\s+)?(?:wrong|incorrect|not right)\b|\bwrong name\b/i;
/** Grace asking for the corrected name (not checking one: "is that the correct name?"). */
const CORRECT_NAME_ASK =
  /\b(?:(?:correct|right|new|updated)\s+(?:spelling of (?:your |the )?)?name|spelling of your name again|what (?:should|would) (?:the|your) name be|what name should)\b/i;
/** Words a caller puts in front of the corrected name. */
const CORRECTION_LEAD = new Set(
  ("no nope sorry oh uh um so well okay ok actually yeah yes like basically just it it's its is " +
    "my the name full first should be make change update to i i'm want wanted please can you " +
    "could correct right new one call me instead rather sorry").split(" "),
);

/** The name given in answer to a name change, and the caller turn it is in. */
function nameCorrection(
  turns: ReadonlyArray<{ speaker: string; text: string }>,
): { value: string; at: number } | null {
  let waiting = 0;
  let found: { value: string; at: number } | null = null;
  for (const [at, turn] of turns.entries()) {
    if (turn.speaker === "agent") {
      if (CORRECT_NAME_ASK.test(turn.text) && !/\b(?:is that|did i|was that)\b/i.test(turn.text)) {
        waiting = 2;
      }
      continue;
    }
    if (turn.speaker !== "caller") {
      continue;
    }
    const asking = NAME_CHANGE_REQUEST.test(turn.text);
    if (asking || waiting > 0) {
      const words = wordsOf(turn.text.replace(/\b(?:it should be|make it|change it to|name to)\b/gi, " "));
      let start = 0;
      while (start < words.length && CORRECTION_LEAD.has(words[start]!)) {
        start += 1;
      }
      // "change my name to akash kumar": what follows the request.
      const rest = words.slice(start);
      const whole = rest.join(" ");
      if (
        rest.length >= 1 &&
        rest.length <= 3 &&
        rest.every((word) => canBeName(word)) &&
        !rest.some((word) => PLACE_WORDS.has(word)) &&
        !new RegExp(FIXTURE.source, "i").test(whole)
      ) {
        found = { value: rest.map(capitalize).join(" "), at };
        waiting = 0;
        continue;
      }
    }
    waiting = asking ? 2 : Math.max(0, waiting - 1);
  }
  return found;
}

/** "can you update my full name", "change the name to", "fix my last name". */
const NAME_UPDATE =
  /\b(?:update|change|correct|fix|edit|spell)\s+(?:my|the|his|her)\s+(?:full\s+|first\s+|last\s+)?name\b|\bname\s+(?:should be|is actually|needs to be)\b/i;

/**
 * 2026-10-23, client call: after "you're all set", the caller asked "can you
 * update my full name" and spelled it. Grace confirmed the name and then
 * asked for the street address again, which the caller had already given and
 * confirmed. A name update is about the name; nothing else is reopened.
 */
export function nameUpdateNote(callerTexts: readonly string[]): string | null {
  const latest = (callerTexts.at(-1) ?? "").trim();
  if (!latest || !NAME_UPDATE.test(latest)) {
    return null;
  }
  return (
    "[The caller is updating their NAME only. Say the corrected name back once, spelled out, " +
    "using the call notes above. Do NOT ask again for the address, the phone number, or anything " +
    "else already given, and do not restart the intake. If their request was already saved, save " +
    "the corrected name with createCustomer using the same phone and address.]"
  );
}

/**
 * QA 2026-10-13: a caller who volunteered the address while Grace was waiting
 * on a different question ("is it leaking right now?") was ignored, and she
 * asked her question again; the address was never read back and the request
 * was never saved. When the caller's latest words carry a street address that
 * has not been read back yet, the next reply reads it back (asking for the ZIP
 * if there is none) and nothing else.
 */
export function addressReadbackNote(
  callerTexts: readonly string[],
  agentTexts: readonly string[],
): string | null {
  const latest = callerTexts.at(-1) ?? "";
  const street = lastStreet([latest]) ?? lastStreet(callerTexts.slice(-2));
  if (!street) {
    return null;
  }
  const houseNumber = street.split(" ")[0] ?? "";
  const alreadyReadBack = agentTexts.some((text) =>
    collapseSpokenDigits(text).replace(/[\s-]/g, "").includes(houseNumber),
  );
  if (alreadyReadBack) {
    // 2026-10-22, reading a whole simulated call's notes turn by turn: the
    // caller said "actually it's 4512 maple street apartment b" AFTER the
    // read-back, so this returned null (the house number had been said) and
    // the dispute note did not fire either (nothing about it is a negation).
    // The turn produced no instruction at all about the apartment — the one
    // thing the caller had just taken the trouble to add. It reaches the
    // saved address now via the notes, but a caller who adds a unit and
    // hears nothing back is the "it didn't pay attention" complaint again.
    const unit = unitIn(street);
    const unitSaid =
      unit !== null && agentTexts.some((text) => text.toLowerCase().includes(unit.toLowerCase()));
    if (unit !== null && !unitSaid) {
      return (
        `[The caller added a unit to their address: "${unit}". Say only "Got it, ${unit}." and ` +
        "carry on with what you were doing. Do not read the whole address back again, and " +
        "include the unit when you save the address.]"
      );
    }
    return null;
  }
  const zip = lastZip(callerTexts);
  const streetWords = street.split(" ");
  const spokenStreet =
    streetWords.length > 1 && /^\d{3,}$/.test(streetWords[0] ?? "")
      ? [
          streetWords[0]!
            .split("")
            .map((d) => (d === "0" ? "oh" : d))
            .join("-"),
          ...streetWords.slice(1),
        ].join(" ")
      : street;
  // Has the agent already read back a different address? If so, this is a
  // correction -- not a first-time readback.
  const everReadBackAddress = agentTexts.some(readBackAnAddress);
  if (everReadBackAddress) {
    return `[The caller corrected their address to "${spokenStreet}". Say ONLY "Got it, ${spokenStreet}." and continue to the next question. Do NOT read the full address again or ask them to confirm it a second time.]`;
  }
  // 2026-10-22, client call: "the system confirmed my address more than
  // three times, which is unnecessary and makes the call repetitive ... it
  // should only reconfirm it once, at the end of the call."
  //
  // So taking the address no longer confirms it. A missing ZIP is still
  // asked for, because that is COLLECTING a fact rather than confirming one,
  // and the address is then read back exactly once, in the closing
  // confirmation alongside the name and the number (callbackNumberNote).
  if (zip) {
    return null;
  }
  return `[The caller just gave their street address but no ZIP. Your whole reply: ask for the ZIP. Do not read the address back, that happens once at the end. Ask nothing else.]`;
}
