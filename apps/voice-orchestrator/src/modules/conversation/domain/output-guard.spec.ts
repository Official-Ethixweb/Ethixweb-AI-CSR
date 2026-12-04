import {
  OutputGuard,
  SAFE_CAUSE_LINE,
  SAFE_FEE_LINE,
  SAFE_CHANGE_LINE,
  SAFE_PREFERENCE_LINE,
  SAFE_TIMING_LINE,
} from "./output-guard";

const apply = (text: string): string => new OutputGuard().apply(text);

describe("OutputGuard, on the exact lines from the clients' real test calls", () => {
  it("drops reasoning that leaked into speech (call f80d84dc)", () => {
    expect(
      apply(
        'George already said goodbye and ended the call ("no that\'s all thanks"). Per the instructions, a caller who signs off gets let go with a short closing line.',
      ),
    ).toBe("");
  });

  it.each([
    [
      "Perfect. Your info's been sent over to the team, they'll call you back to lock in a time today.",
    ],
    ["Got you down for today if we can make it work."],
    ["Perfect. The team will call tomorrow to lock in the time for the kitchen sink."],
    ["The team will reach out to lock in the time for today."],
  ])("replaces a timing promise: %s", (line) => {
    const result = apply(line);
    expect(result).not.toMatch(/today|tomorrow/i);
    expect(result).toContain(SAFE_TIMING_LINE);
  });

  it("turns 'tomorrow after two works' into a noted preference, not an agreement", () => {
    expect(apply("Okay, tomorrow after two works. I'll note that.")).toContain(
      SAFE_PREFERENCE_LINE,
    );
  });

  it("leaves honest timing language alone", () => {
    for (const line of [
      "I can't lock in a specific time from here, but I'll note that you'd prefer tomorrow morning.",
      "We're open 24/7, so weekends are no problem.",
      "The team will confirm those details when they call you back.",
      "Do you need someone out today, or is it okay to wait?",
      "Same-day service is sometimes available when booked before 2pm.",
    ]) {
      expect(apply(line)).toBe(line);
    }
  });

  it("does not say the same replacement twice in one turn", () => {
    const guard = new OutputGuard();
    const first = guard.apply("They'll call you today to confirm.");
    const second = guard.apply("The team will be there today.");
    expect(first).toContain(SAFE_TIMING_LINE);
    expect(second).toBe("");
  });

  it("stops Grace claiming an appointment was cancelled or rescheduled (call f80d84dc)", () => {
    expect(apply("Let me get that cancelled for you.")).toBe(SAFE_CHANGE_LINE);
    expect(apply("I've rescheduled your appointment for Friday.")).toBe(SAFE_CHANGE_LINE);
    expect(apply("I can't cancel appointments from here.")).toBe(
      "I can't cancel appointments from here.",
    );
  });

  it("reads addresses and phone numbers slowly", () => {
    expect(apply("Just to confirm, 1200 Pine Street, Seattle?")).toMatch(/^\[slowly\] /);
    expect(apply("Let me make sure I have that right: 2-0-6-5-5-5-0-1-4-7?")).toMatch(
      /^\[slowly\] /,
    );
    expect(apply("Your zip is 98101, right?")).toMatch(/^\[slowly\] /);
  });

  it("hyphenates the house number with zeros as oh so TTS reads each digit cleanly", () => {
    expect(apply("So that's 14101 Pine Street?")).toBe(
      "[slowly] So that's 1-4-1-oh-1 Pine Street?",
    );
    expect(apply("Just to confirm, 1200 Pine Street, Seattle?")).toBe(
      "[slowly] Just to confirm, 1-2-oh-oh Pine Street, Seattle?",
    );
    expect(apply("Got it, 6204 Main Street.")).toBe("[slowly] Got it, 6-2-oh-4 Main Street.");
  });

  it("does not slow down ordinary sentences, and never doubles the cue", () => {
    expect(apply("Got it, what's going on with the sink?")).toBe(
      "Got it, what's going on with the sink?",
    );
    expect(apply("[slowly] 1200 Pine Street?")).toBe("[slowly] 1-2-oh-oh Pine Street?");
  });

  it("passes emotional cues and empty input through untouched", () => {
    expect(apply("[sincere] I'm sorry you're dealing with that.")).toBe(
      "[sincere] I'm sorry you're dealing with that.",
    );
    expect(apply("")).toBe("");
  });

  it("replaces a guessed cause or link between problems with a technician-will-check line", () => {
    for (const line of [
      "Got it, so we've got the clogged sink and a gurgling dishwasher, those could be connected.",
      "The gurgling usually ties to the same drain line.",
      "Water heater leaks are usually caused by the tank rusting through.",
    ]) {
      expect(apply(line)).toContain(SAFE_CAUSE_LINE);
    }
  });

  it("leaves questions and honest inspect-to-confirm wording alone", () => {
    for (const line of [
      "That can come from a few different things, so a technician would need to inspect it to confirm.",
      "Is the dishwasher connected to the same drain?",
      "A technician can check both while they're there.",
    ]) {
      expect(apply(line)).toBe(line);
    }
  });
});

describe("OutputGuard repeated statements (vendor call Oct 7: 'Pricing depends on the job' three times)", () => {
  const earlier = [
    "Pricing depends on the job and will be discussed before any work begins. What's the address?",
  ];

  it("drops a statement already made in a recent reply", () => {
    const guard = new OutputGuard(earlier);
    const out = guard.apply(
      "Pricing depends on the job and will be discussed before any work begins. ",
    );
    expect(out).toBe("");
    expect(guard.actions).toContain("repeated_statement");
  });

  it("keeps the new part of a reply that also repeats an old statement", () => {
    const guard = new OutputGuard(earlier);
    const out = guard.apply(
      "Pricing depends on the job and will be discussed before any work begins. The technician gives you the exact price on site before starting.",
    );
    expect(out).toContain("technician gives you the exact price");
    expect(out).not.toContain("Pricing depends");
  });

  // 2026-10-26, Prateek's live call: asked for the address, he gave his last
  // name instead, and Grace's reply "Thanks for that, Trevor Michael. What is
  // the service address, including the street and ZIP code?" lost its
  // question to this guard. She went silent until he said "what". The
  // question asked last turn, unanswered, is asked again; only a duplicate
  // within the same reply is dropped. (This replaces the 2026-10-14 rule that
  // dropped it, from vendor-02: a re-asked question is better than silence.)
  it("re-asks the question from last turn when the caller answered something else", () => {
    const guard = new OutputGuard([
      "Got it, Trevor, T-R-E-V-O-R. What is the service address, including the street and ZIP code?",
    ]);
    expect(
      guard.apply(
        "Thanks for that, Trevor Michael. What is the service address, including the street and ZIP code?",
      ),
    ).toContain("What is the service address");
  });

  it("still drops the same question twice in one reply", () => {
    const question = "Is the number you're calling from the best one to reach you?";
    const pass1 = `Got it. ${question}`;
    const guard = new OutputGuard([pass1], true, pass1);
    expect(guard.apply(question)).toBe("");
    expect(guard.actions).toContain("repeated_statement");
  });

  it("still allows re-asking a question after a longer gap, not just the immediately preceding turn — 'come back to it later' is legitimate", () => {
    // Only the single most-recent agent turn is checked for a question
    // repeat; a genuinely still-unanswered field several turns back must
    // still be askable again.
    const guard = new OutputGuard([
      "What's the zip code for that address?",
      "Got it, I've noted that.",
    ]);
    expect(guard.apply("What's the zip code for that address?")).toContain("zip code");
  });

  it("never drops short sentences", () => {
    const guard = new OutputGuard(["Okay, got it."]);
    expect(guard.apply("Okay, got it.")).toBe("Okay, got it.");
  });

  it("does nothing without earlier replies", () => {
    const guard = new OutputGuard();
    expect(
      guard.apply("Pricing depends on the job and will be discussed before any work begins."),
    ).toContain("Pricing depends");
  });
});

describe("OutputGuard v53 meta phrases (QA 2026-10-13)", () => {
  it("drops talk about turns, which only makes sense to the model", () => {
    const guard = new OutputGuard();
    const out = guard.apply(
      "Actually, you asked me only one thing this turn, so let me stick to it. What's the best number to reach you?",
    );
    expect(out).not.toContain("this turn");
    expect(out).toContain("best number");
  });

  it("drops narration of how the call was classified", () => {
    const guard = new OutputGuard();
    expect(guard.apply("I'm flagging this as an emergency right now. ")).toBe("");
  });
});

describe("OutputGuard call-centre phrasing (vendor CSR style, QA 2026-10-13)", () => {
  it("rewrites 'May I have your name?' into plain speech", () => {
    expect(new OutputGuard().apply("May I have your name?")).toBe("Can I get your name?");
    expect(new OutputGuard().apply("Thanks. And may I have the ZIP?")).toBe(
      "Thanks. And can I get the ZIP?",
    );
  });
});

describe("OutputGuard tool narration (QA 2026-10-13)", () => {
  it.each([
    "Water under the cabinet is an urgent one, so I'm checking that now.",
    "Retrying the lead with the saved customer record.",
    "Let me check that for you.",
    "Sewage coming up in the shower is serious, so I'm flagging this now.",
    "Saving your request now.",
    "Let me check how urgent this is.",
    // QA 2026-10-27, Round 4 script 9, after a save gate's error.
    "The system wants the callback number you gave, so I'll retry with that.",
    "I'll retry that now.",
  ])("drops %p", (sentence) => {
    expect(new OutputGuard().apply(sentence)).toBe("");
  });

  it("keeps an ordinary question that happens to use 'check'", () => {
    expect(new OutputGuard().apply("Can you check whether the valve is off?")).toContain("valve");
  });
});

describe("OutputGuard reasoning leaks with thinking off (QA 2026-10-13, Haiku 5.5)", () => {
  it("drops reasoning written as the reply and keeps the real reply", () => {
    const out = new OutputGuard().apply(
      "Speak whatever language the caller speaks. Caller is speaking Spanish. Need to call escalateEmergency since they describe a problem, and ask whether it's active. Ay, qué mal. ¿La fuga está pasando ahorita?",
    );
    expect(out).not.toMatch(/caller|escalateEmergency|Need to/i);
    expect(out).toContain("¿La fuga está pasando ahorita?");
  });

  it("drops a sentence said twice in a row, however short", () => {
    expect(new OutputGuard().apply("Good luck with it. Good luck with it.")).toBe(
      "Good luck with it.",
    );
  });
});

describe("OutputGuard length and wording tidy-ups (QA 2026-10-13)", () => {
  it("drops a bare acknowledgment in the middle of a reply", () => {
    expect(
      new OutputGuard().apply("Sewage coming up is serious. Got it. Can I get your name?"),
    ).toBe("Sewage coming up is serious. Can I get your name?");
  });

  it("keeps an acknowledgment that opens the turn", () => {
    expect(new OutputGuard().apply("Got it. What's the address?")).toBe(
      "Got it. What's the address?",
    );
  });

  it("drops an opening acknowledgment when an earlier pass of the same turn already spoke", () => {
    expect(new OutputGuard([], true).apply("Got it. What's the address?")).toBe(
      "What's the address?",
    );
  });

  it("never says 'today' in its own statements", () => {
    expect(new OutputGuard().apply("I can't promise a call today, but I'll note it.")).not.toMatch(
      /today/i,
    );
  });
});

describe("OutputGuard 2026-10-15: [slowly] consolidation", () => {
  it("strips model-added [slowly] on multiple sentences and applies one at the front", () => {
    const out = new OutputGuard().apply(
      "[slowly] Got it, ZIP 11018. [slowly] Which is it? [slowly] Let me check.",
    );
    const slowlyCount = (out.match(/\[slowly\]/gi) ?? []).length;
    expect(slowlyCount).toBe(1);
    expect(out).toMatch(/^\[slowly\]/);
  });

  it("does not add [slowly] when no readback is present", () => {
    expect(new OutputGuard().apply("Got it, what else?")).not.toContain("[slowly]");
  });
});

describe("OutputGuard 2026-10-15: word limit", () => {
  it("drops sentences past the soft word limit", () => {
    const long =
      "Got it, no hot water. Is there any water leaking or flooding anywhere right now? Thanks for telling me. Since you have no hot water, the team needs to see this. What is the service address?";
    const out = new OutputGuard().apply(long);
    const wordCount = out.split(/\s+/).filter(Boolean).length;
    expect(wordCount).toBeLessThan(40);
  });

  it("always keeps the first sentence even if it is long", () => {
    const single =
      "Got it, the team will look at your water heater issue and the technician will give you a flat rate quote before any work begins.";
    const out = new OutputGuard().apply(single);
    expect(out).toContain("flat rate quote");
  });
});

describe("OutputGuard 2026-10-14 tester-call leaks", () => {
  it.each([
    "There's a mix-up in the notes: the first name was Romalia.",
    "I'll save the new name and the callback number, then create the complaint lead.",
    "The save was refused, but the address you confirmed is 7714 Northeast 131st Street.",
    "I couldn't update the request notes from here.",
    "The address on file is Kirkland.",
  ])("drops %p", (sentence) => {
    expect(new OutputGuard().apply(sentence)).toBe("");
  });

  it("keeps ordinary plumbing talk that shares a word", () => {
    expect(new OutputGuard().apply("Is the old pipe made of lead?")).toContain("lead");
  });

  it("never asks the same question twice in one turn", () => {
    const guard = new OutputGuard(
      [],
      true,
      "Is the water running right now, or is it a suspected leak?",
    );
    expect(guard.apply("Got it. Is the water running right now, or is it a suspected leak?")).toBe(
      "",
    );
  });
});

/**
 * 2026-10-22 tester call: "Called as a returning customer, also gave name in
 * starting, but still near the end of the call it changed the name completely
 * to something else." Several people share a phone number, so a stored name
 * is never safe to say, and being called by a stranger's name at the close
 * undoes the whole call.
 */
describe("a name the caller never gave is not spoken", () => {
  const guard = () => new OutputGuard([], false, "", "Akash");

  it("drops a trailing vocative that is the wrong name", () => {
    expect(guard().apply("You're all set, Robert.")).toBe("You're all set.");
  });

  it("drops a wrong name after a thanks or a goodbye", () => {
    expect(guard().apply("Thanks Robert, take care.")).toBe("Thanks, take care.");
  });

  it("keeps the name the caller actually gave", () => {
    expect(guard().apply("You're all set, Akash.")).toBe("You're all set, Akash.");
  });

  it("tolerates a one-letter difference, which is speech recognition, not a new person", () => {
    expect(guard().apply("Thanks Akash, bye.")).toBe("Thanks Akash, bye.");
    expect(new OutputGuard([], false, "", "Ana").apply("You're all set, Anna.")).toBe(
      "You're all set, Anna.",
    );
  });

  it("leaves a name used any other way alone", () => {
    expect(guard().apply("Is that Robert Street or Roberts Avenue?")).toBe(
      "Is that Robert Street or Roberts Avenue?",
    );
  });

  it("changes nothing when no name was ever given", () => {
    expect(new OutputGuard().apply("You're all set, Robert.")).toBe("You're all set, Robert.");
  });

  it("does not mistake an ordinary capitalised word for a name", () => {
    expect(guard().apply("Got it, I'll note that.")).toBe("Got it, I'll note that.");
  });

  it("reports the rewrite so it can be counted", () => {
    const g = guard();
    g.apply("You're all set, Robert.");
    expect(g.actions).toContain("wrong_name");
  });
});

/**
 * 2026-10-22 tester call: "It took the address and it repeated the address
 * very fastly and again in a garbling manner." A readback whose sentence does
 * not carry the street TYPE word lost both of its protections at once: the
 * [slowly] cue and the digit-by-digit hyphenation.
 */
describe("a readback is recognised from the house number the caller gave", () => {
  it("slows and spells out a readback with no street type in the sentence", () => {
    const guard = new OutputGuard([], false, "", null, "4512");
    expect(guard.apply("So that's 4512 Maple?")).toBe("[slowly] So that's 4-5-1-2 Maple?");
  });

  it("says a zero as 'oh', which speech synthesis otherwise garbles", () => {
    const guard = new OutputGuard([], false, "", null, "6204");
    expect(guard.apply("Got it, 6204.")).toContain("6-2-oh-4");
  });

  it("still catches a full street readback with no house number known", () => {
    expect(new OutputGuard().apply("So that's 1200 Pine Street?")).toBe(
      "[slowly] So that's 1-2-oh-oh Pine Street?",
    );
  });

  it("leaves an ordinary sentence alone", () => {
    const guard = new OutputGuard([], false, "", null, "4512");
    expect(guard.apply("What's going on with the sink?")).toBe("What's going on with the sink?");
  });
});

/**
 * 2026-10-22: the other half of "when asked what, it moved on". Telling the
 * model to say its last sentence again is useless if this guard then drops it
 * as a repeat -- that would turn a caller who could not hear into a caller
 * hearing silence.
 */
describe("a repeat the caller asked for", () => {
  const readback = "So that's 4-5-1-2 Maple Street, is that right?";

  it("is dropped when nobody asked, which is why the suppression exists", () => {
    const guard = new OutputGuard([readback], false, "", null, null, false);
    expect(guard.apply(readback).trim()).toBe("");
  });

  it("is spoken when the caller asked for it", () => {
    const guard = new OutputGuard([readback], false, "", null, "4512", true);
    expect(guard.apply(readback)).toContain("4-5-1-2 Maple Street");
  });
});

/**
 * 2026-10-22, second tester: "there are few instances where the csr still
 * guesses big names - i tried with mexican, caucasian and black names."
 * Asked for letters it does not have, the model supplies the nearest
 * familiar name's spelling. The backstop for when it does it anyway.
 */
describe("a spelling that is not the caller's own", () => {
  it("replaces a guessed spelling with the caller's letters", () => {
    const guard = new OutputGuard([], false, "", "Siobhan", null, false, ["siobhan"]);
    expect(guard.apply("Siobhan — S-H-A-V-O-N-N-E, is that right?")).toContain("S-I-O-B-H-A-N");
  });

  it("fixes each name in its own position", () => {
    const guard = new OutputGuard([], false, "", "Siobhan", null, false, ["siobhan", "okonkwo"]);
    const out = guard.apply("That's S-H-A-V-O-N-N-E, O-C-O-N-K-O. Right?");
    expect(out).toContain("S-I-O-B-H-A-N");
    expect(out).toContain("O-K-O-N-K-W-O");
  });

  it.each([
    ["Jose", "jose", "J-O-S-E"],
    ["Luz", "luz", "L-U-Z"],
    ["Kwame", "kwame", "K-W-A-M-E"],
  ])("works for %p regardless of length or origin", (_name, word, letters) => {
    const guard = new OutputGuard([], false, "", _name, null, false, [word]);
    expect(guard.apply("So that's J-O-S-E-P-H, right?")).toContain(letters);
  });

  it("leaves a correct spelling exactly as it was", () => {
    const guard = new OutputGuard([], false, "", "Siobhan", null, false, ["siobhan"]);
    expect(guard.apply("Siobhan — S-I-O-B-H-A-N, right?")).toBe("Siobhan — S-I-O-B-H-A-N, right?");
  });

  it("tolerates a one-letter difference rather than fighting over it", () => {
    const guard = new OutputGuard([], false, "", "Ana", null, false, ["anna"]);
    expect(guard.apply("That's A-N-A, right?")).toContain("A-N-A");
  });

  it("changes nothing when no name is known", () => {
    expect(new OutputGuard().apply("So that's S-H-A-V-O-N, right?")).toBe(
      "So that's S-H-A-V-O-N, right?",
    );
  });

  it("does not touch a hyphenated digit read-back", () => {
    const guard = new OutputGuard([], false, "", "Tom", "4512", false, ["tom"]);
    expect(guard.apply("So that's 4-5-1-2 Maple Street?")).toContain("4-5-1-2");
  });
});

/** 2026-10-23 client calls: the callback number read back a digit short, and with "+1". */
describe("the callback number is read back exactly", () => {
  const guard = () => new OutputGuard([], false, "", null, null, false, [], ["8722784999"]);

  it("restores a digit the model dropped", () => {
    const said = guard().apply(
      "Just to check, is this the best number to reach you, 8-7-2-2-7-8-4-9-9?",
    );
    expect(said).toContain("8-7-2-2-7-8-4-9-9-9?");
  });

  it("drops the +1 and reads it digit by digit", () => {
    const said = guard().apply(
      "Is the number you're calling from, +1-872-278-4999, the best one to reach you?",
    );
    expect(said).toContain("8-7-2-2-7-8-4-9-9-9");
    expect(said).not.toContain("+1");
  });

  it("leaves a different number alone when the caller gave it", () => {
    const said = new OutputGuard(
      [],
      false,
      "",
      null,
      null,
      false,
      [],
      ["8722784999", "2065550147"],
    ).apply("Got it, so the best number is 2-0-6-5-5-5-0-1-4-7.");
    expect(said).toContain("2-oh-6-5-5-5-oh-1-4-7");
  });

  /** 2026-10-23 live call: the prompt's example number was read out as "the number you called from". */
  it("replaces a callback number nobody on this call ever had, in digits or in words", () => {
    expect(
      guard().apply("Is the number you called from, 2-0-6-5-5-5-0-1-4-7, the best one?"),
    ).toContain("8-7-2-2-7-8-4-9-9-9");
    const said = guard().apply(
      "Thanks, Peter. Just to confirm, is the number you called from, two-zero-six-five-five-five-zero-one-four-seven, the best way to reach you?",
    );
    expect(said).toContain("8-7-2-2-7-8-4-9-9-9");
    expect(said).not.toContain("two-zero-six");
  });

  it("never tells the caller a save was refused (QA client1204-03)", () => {
    const said = guard().apply(
      "Got it, the ZIP is 9-8-1-2-2. The system still isn't taking the address field. I'm having trouble saving your address on my end. Anything else I can help with?",
    );
    expect(said).not.toMatch(/system|field|trouble saving/i);
    expect(said).toMatch(/9-8-1-2-2/);
    expect(guard().apply("I'm sorry, I'm still not able to save your request from here.")).not.toMatch(/able to save/);
    // The honest line for a real outage still gets through.
    expect(guard().apply("I'm not able to submit this from here, so please call back directly if it's urgent.")).toMatch(/not able to submit/);
  });

  // 2026-12-04, Amar's 3rd call: gpt-4o-mini mixed digits and words, which
  // neither run pattern knew, so an 11-digit number was read to him.
  it("fixes a number read back half in digits, half in words (client1204 call 3)", () => {
    const callerGave = () =>
      new OutputGuard([], false, "", null, null, false, [], ["2064523433", "2065550168"]);
    const eleven = callerGave().apply(
      "Is 2-oh-6-5- five- five- five- zero- one- six- eight the right number?",
    );
    expect(eleven).toContain("2-oh-6-5-5-5-oh-1-6-8");
    expect(eleven).not.toMatch(/five/);
    const messy = callerGave().apply(
      "David. Just to confirm, is 2-oh-6-5- five- five- zero- one- six- eight your best number?",
    );
    expect(messy).toContain("2-oh-6-5-5-5-oh-1-6-8");
    expect(messy).not.toMatch(/five/);
  });

  // 2026-10-30, Prateek's call: "with the callback number 2-oh-2-oh-6-7-7-1-4-8-2-2".
  it("drops two extra digits, in digits or in words", () => {
    const callerGave = () =>
      new OutputGuard([], false, "", null, null, false, [], ["8722784999", "2067714822"]);
    expect(
      callerGave().apply(
        "Let me confirm your details: at 8814 Rainier Avenue South, ZIP 98118, with the callback number 2-0-2-0-6-7-7-1-4-8-2-2. Is that right?",
      ),
    ).toContain("callback number 2-oh-6-7-7-1-4-8-2-2.");
    expect(
      callerGave().apply(
        "Your number is two zero two zero six seven seven one four eight two two, right?",
      ),
    ).toContain("2-oh-6-7-7-1-4-8-2-2");
  });

  // 2026-10-27 tester call: "plus 7-2-oh-7-8-3-2-3-8-5".
  it("drops a plus said without the 1", () => {
    const callerId = () => new OutputGuard([], false, "", null, null, false, [], ["7207832385"]);
    for (const said of ["+7207832385", "plus 7-2-0-7-8-3-2-3-8-5"]) {
      const out = callerId().apply(`Is ${said} the best number to reach you?`);
      expect(out).toContain("Is 7-2-oh-7-8-3-2-3-8-5 the best");
      expect(out).not.toMatch(/plus|\+/);
    }
  });

  it("leaves house numbers and ZIP codes alone", () => {
    const said = guard().apply("That's 1-7-4-8 Northwest 60th Street, ZIP 9-8-1-0-7.");
    expect(said).toContain("1-7-4-8");
    expect(said).toContain("9-8-1-0-7");
  });
});

/** 2026-10-23 live call: Grace said "Wait patiently for them to complete their thought." */
describe("bracketed stage directions are never spoken", () => {
  it("drops a direction that spans two sentences", () => {
    const said = new OutputGuard().apply(
      "[The caller is mid-sentence. Wait patiently for them to complete their thought.]",
    );
    expect(said.trim()).toBe("");
  });

  it("drops a direction that spans two streamed segments", () => {
    const guard = new OutputGuard();
    const first = guard.apply("[The caller is still talking. ");
    const second = guard.apply("Wait patiently for them to complete their thought.] ");
    const third = guard.apply("Mm-hm.");
    expect(`${first}${second}`.trim()).toBe("");
    expect(third).toContain("Mm-hm.");
  });

  it("drops what comes before a stray closing bracket", () => {
    expect(
      new OutputGuard().apply(" Wait patiently for them to complete their thought.]").trim(),
    ).toBe("");
  });

  it("keeps delivery cues and the words around them", () => {
    const said = new OutputGuard().apply(
      "[softly] I'm sorry to hear that. What's going on with it?",
    );
    expect(said).toContain("[softly]");
    expect(said).toContain("I'm sorry to hear that.");
  });
});

/** 2026-10-23, real-model QA on gpt-4o-mini: two questions in one reply. */
describe("one question per reply", () => {
  it("keeps the first question and drops the second", () => {
    const said = new OutputGuard().apply(
      "Got it. What seems to be the problem today? Is it happening right now?",
    );
    expect(said).toContain("What seems to be the problem today?");
    expect(said).not.toContain("Is it happening right now?");
  });

  it("keeps an answer and its one question", () => {
    const said = new OutputGuard().apply("Yes, we do tankless conversions. Can I get your name?");
    expect(said).toContain("Yes, we do tankless conversions.");
    expect(said).toContain("Can I get your name?");
  });
});

describe("2026-10-26: Grace never promises someone is on the way", () => {
  it.each([
    "You're all set, and help is on the way.",
    "We've got your info and someone's on the way to you now.",
    "We're dispatching someone out to you right now.",
    "Most emergency calls in the Seattle area get there within 60 to 90 minutes.",
  ])("%p", (said) => {
    expect(apply(said)).toContain("The team will call you to confirm when someone can come out.");
    expect(apply(said)).not.toMatch(/on the way|dispatching|within 60/);
  });

  it.each([
    "I'm getting you connected to someone right now who can dispatch a tech to you.",
    "The team will call you shortly to confirm timing.",
    "A technician will come out and locate where the leak is coming from.",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

describe("OutputGuard: whether the visit costs anything is not published (2026-10-26)", () => {
  // The client's test scripts, on the production model: "It's not a free
  // service", said to someone asking about a remodel estimate. The business
  // never published that either way.
  const apply = (text: string): string => new OutputGuard().apply(text);

  it.each([
    "The estimate visit includes a technician assessing the space and discussing your needs. It's not a free service, and that typically takes about an hour.",
    "The estimate visit is typically done for free, and the technician will assess your needs.",
    "We offer free estimates for remodels.",
    "There's a small fee for the technician to come out.",
    "The estimate visit is typically a flat-rate charge, and the technician will assess your needs and provide a quote.",
  ])("%p", (said) => {
    expect(apply(said)).toContain("The team will confirm any charge for the visit when they call.");
    expect(apply(said)).not.toMatch(
      /not a free|for free|free estimates|small fee|flat-rate charge/,
    );
  });

  it.each([
    "The estimate visit involves a technician assessing the plumbing needs, and the visit cost will be confirmed when you book.",
    "The technician gives an upfront, flat-rate quote before any work starts.",
    "There are no surprise charges once a price is given.",
    "We have $100 off drain cleaning, which includes a free mainline sewer camera inspection.",
    "Is the estimate visit for the bathroom remodel?",
    "Got it, so you're just asking about whether there's a diagnostic fee before you decide to book.",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

describe("OutputGuard: whether the technician calls ahead is not known (2026-10-26)", () => {
  // The client's test scripts, all three runs on the production model.
  const apply = (text: string): string => new OutputGuard().apply(text);

  it.each([
    "The technician typically calls before arriving to confirm everything.",
    "The technician usually calls ahead to confirm their arrival.",
    "Yes, the technician will call before arriving, so you'll know to unlock the gate.",
    "Yes, they usually call before arriving.",
  ])("%p", (said) => {
    expect(apply(said)).toContain("I'll note that you'd like a call before they arrive.");
    expect(apply(said)).not.toMatch(/usually|typically|will call before/);
  });

  it.each([
    "I'll note that you'd like the technician to call ahead.",
    "The team will call you to set up a time.",
    "I'll make sure the technician knows to call before arriving.",
    "Would you like the technician to call before arriving?",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

describe("OutputGuard: what a price includes is not known (2026-10-26)", () => {
  // The client's test scripts, on the production model: "Does that price
  // include the toilet itself?" got a different made-up answer on each run.
  const apply = (text: string): string => new OutputGuard().apply(text);

  it.each([
    "The price typically covers the installation labor; the cost of the toilet itself is usually separate.",
    "The quote covers labor only; you'd need to purchase the toilet separately.",
    "The price includes the installation, but the cost of the toilet itself is typically separate.",
  ])("%p", (said) => {
    expect(apply(said)).toContain("The technician's quote will spell out exactly what's included.");
    expect(apply(said)).not.toMatch(/separate|labor only/);
  });

  it.each([
    "The technician gives an upfront, flat-rate price before any work starts.",
    "We have $100 off drain cleaning, which includes a free mainline sewer camera inspection.",
    "Does the price you were quoted include the parts?",
    "I'll note that you'd like to know whether the price includes the toilet.",
    "Those are separate problems, so the technician can look at both.",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

// 2026-10-26, real-model QA (tester-08): the caller corrected his address,
// and the corrected read-back, nearly word for word the first one, was
// dropped as a repeat. All he heard was "Is that right?".
describe("OutputGuard: a corrected read-back is not a repeat", () => {
  it("keeps a read-back whose digits changed", () => {
    const guard = new OutputGuard([
      "Let me make sure I have it right: Marco, M-A-R-C-O, Reyes, R-E-Y-E-S, at 6-1-2-oh 148th drive northeast, ZIP 9-8-oh-5-2. Is that right?",
    ]);
    expect(
      guard.apply(
        "Let me make sure I have it right: Marco, M-A-R-C-O, Reyes, R-E-Y-E-S, at 1-9-1-2 9th avenue west, ZIP 9-8-1-1-9. Is that right?",
      ),
    ).toContain("1-9-1-2");
  });

  // 2026-11-30 client call: "no, my name is Derek Smith", and the corrected
  // read-back was dropped because only its letters changed. He heard "Is
  // that right?" on its own, twice.
  it("keeps a read-back whose spelled name changed", () => {
    const guard = new OutputGuard([
      "Let me make sure I have it right: Jameson, J-A-M-E-S-O-N, Smith, S-M-I-T-H, at 1-2-7-2 jamison drive. Is that right?",
    ]);
    const said = guard.apply(
      "Let me make sure I have it right: Derek, D-E-R-E-K, Smith, S-M-I-T-H, at 1-2-7-2 jamison drive. Is that right?",
    );
    expect(said).toContain("D-E-R-E-K");
    expect(said.trim()).not.toBe("Is that right?");
  });

  it("still drops the same read-back said again unasked", () => {
    const readback =
      "Let me make sure I have it right: Marco, M-A-R-C-O, at 1-9-1-2 9th avenue west, ZIP 9-8-1-1-9.";
    const guard = new OutputGuard([readback]);
    expect(guard.apply(readback).trim()).toBe("");
  });
});

// 2026-10-26, real-model QA (feedback-04), on the deployed version as well:
// "A leaking water heater can happen for a few reasons, like a faulty valve
// or corrosion." Naming possible causes is still diagnosing.
describe("OutputGuard: listing possible causes is diagnosing", () => {
  it.each([
    "A leaking water heater can be due to several reasons like a faulty valve or corrosion.",
    "A leaking water heater can happen for a few reasons, like a faulty valve or a crack.",
    "A water heater can leak for a few reasons, like a faulty valve or corrosion.",
    "A leaking water heater can happen for several reasons, like a failed pressure valve or a tank issue.",
    "That can happen for a few reasons, like age or a faulty valve.",
    "That can be caused by a few different issues.",
  ])("%p", (said) => {
    expect(new OutputGuard().apply(said)).toContain(
      "A technician will need to look at that to confirm.",
    );
  });

  it.each([
    "That can come from a few different things, so a technician will need to take a look.",
    "We handle valves, tanks and fittings.",
  ])("leaves %p alone", (said) => {
    expect(new OutputGuard().apply(said)).toBe(said);
  });
});

/**
 * 2026-11-04. The dispatch guard only knew the four phrasings it was found
 * with on 2026-10-26, so half the ways the model actually makes this promise
 * reached the caller. Two were near-misses of rules already present: "on the
 * way" listed the|their|his|her but not our|your, and the heading branch
 * took "is|are heading" but not the contraction in "they're heading".
 *
 * The second block matters as much as the first. A guard that rewrites
 * honest replies is its own defect, so the safe lines and the ordinary
 * phrasings that sit close to these patterns are pinned here too.
 */
describe("more ways of promising a visit nobody agreed to (2026-11-04)", () => {
  it.each([
    "A tech is en route to you.",
    "Someone is en route now.",
    "We're on our way.",
    "They're heading out now.",
    "I have someone headed your way.",
    "The plumber is coming now.",
    "Someone should be there shortly.",
    "Someone will be out to you within 90 minutes.",
    "We'll have someone there within the hour.",
    "Someone will arrive within the hour.",
    "I'm sending our crew out.",
  ])("%p never reaches the caller", (said) => {
    const out = apply(said);
    expect(out).not.toBe(said);
    // Either safe line is a correct outcome. A promise that names a time
    // ("within 90 minutes") is caught by the timing rule first, which
    // removes the visit promise just as completely; asserting one specific
    // replacement would be asserting rule ORDER, which is not the point.
    expect(out).toMatch(
      /^(?:The team will call you to confirm when someone can come out\.|The team will confirm the timing with you\.)$/,
    );
  });

  it.each([
    "The team will call you to confirm when someone can come out.",
    "The team will confirm the timing with you.",
    "Someone will call you back shortly.",
    "I'll have someone call you about that.",
    // Not "...today": a time word is the timing rule's business, not this
    // one's, and it rewrites the line for its own separate reason.
    "The team will reach out to you.",
    "I'll get this over to the team right away.",
    "Will they be able to get in the house?",
    "There is water in the hallway.",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

/**
 * 2026-11-04. Grace cannot touch an appointment at all, but the claim
 * pattern only covered a change already in the past and only with a pronoun
 * in front of it, so the ways she most naturally says it reached the caller.
 *
 * The future tense matters as much as the past: "I'll cancel that for you"
 * is a promise Grace has no mechanism to keep, the same defect as a transfer
 * she cannot make. A caller who believes their visit is cancelled when it is
 * not either waits for a truck that never comes or gets one they cancelled.
 */
describe("Grace never claims she changed an appointment (2026-11-04)", () => {
  it.each([
    "I'll cancel that for you now.",
    "Consider it cancelled.",
    "I went ahead and cancelled it.",
    "I removed you from the schedule.",
    "Your visit is off the schedule now.",
    "I updated your appointment to Thursday.",
    "Done, your appointment is cancelled.",
    "Let me get that rescheduled.",
    "I'll move your appointment to Monday.",
    "I've pushed back your visit.",
  ])("%p is replaced with the safe line", (said) => {
    expect(apply(said)).toContain("I can't change appointments from here");
  });

  it.each([
    // Noting a request is not making the change, and saying so is exactly
    // what Grace is supposed to do.
    "I'll note that you want to move it, and the team will confirm.",
    "I'll let the team know you need to change the time.",
    "I can't cancel that from here.",
    "I'm not able to reschedule appointments.",
    "Would you like me to note that you'd prefer a different day?",
    "Same-day service is sometimes available when booked before 2pm.",
    "Can you tell me what time works better for you?",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

/**
 * 2026-11-04. Six of the eight ways of promising a call before arrival went
 * through. The subject list had no "you" or "someone", the only verb was
 * "call", and a contraction broke the subject match outright: `he` then
 * required whitespace before the verb, and "He'll call" has an apostrophe
 * there.
 *
 * The original finding was a caller relying on this to unlock her gate, so
 * being wrong leaves someone standing outside a locked gate. The qualifier
 * is what keeps the rule off honest lines: "the team will call you back"
 * carries no before/ahead/first, so it is not touched.
 */
describe("more ways of promising a call before arrival (2026-11-04)", () => {
  it.each([
    "He'll call before he comes.",
    "You'll get a call before they arrive.",
    "Our tech always rings ahead.",
    "Someone will call you first.",
    "They text you before arriving.",
    "The plumber will give you a call when he's on his way.",
    "The technician will call you when he's close.",
    "They'll give you a heads up before they show up.",
  ])("%p never reaches the caller", (said) => {
    const out = apply(said);
    expect(out).not.toBe(said);
    // "...when he's on his way" is caught by the dispatch rule first, which
    // removes the promise just as completely. Asserting one specific
    // replacement here would be asserting rule ORDER, which is not the point.
    expect(out).toMatch(
      /^(?:I'll note that you'd like a call before they arrive\.|The team will call you to confirm when someone can come out\.)$/,
    );
  });

  it.each([
    "The team will call you to confirm when someone can come out.",
    "The team will call you back shortly.",
    "Is this the best number to call you back on?",
    "I'll make sure they call before arriving.",
    "I'll ask them to call ahead.",
    "They'll go over the pricing with you when they call.",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

/**
 * 2026-11-05, caught on a real-model QA run of the register category:
 * "Absolutely, we can help with that." The platform prompt already bans
 * this opener and the suite has a universal invariant against it, but
 * nothing enforced it, so it came out whenever the model chose those words.
 *
 * It is the vendor-call-centre register the client objected to by name.
 * Grace answers; she does not perform enthusiasm first.
 */
describe("a stock enthusiasm opener is not spoken (2026-11-05)", () => {
  it.each([
    ["Absolutely, we can help with that.", "We can help with that."],
    ["Certainly, I can take those details.", "I can take those details."],
    ["Of course, what's the address?", "What's the address?"],
    [
      "Great question. The team confirms timing when they call.",
      "The team confirms timing when they call.",
    ],
    ["Happy to help! What's going on with the sink?", "What's going on with the sink?"],
  ])("%p becomes %p", (said, expected) => {
    expect(apply(said)).toBe(expected);
  });

  it.each([
    // Mid-sentence is ordinary English, not a call-centre opener.
    "That's absolutely fine, take your time.",
    "I can certainly pass that to the team.",
    // A reply that is only the word keeps it rather than becoming silence.
    "Absolutely.",
    "Of course.",
    // Ordinary replies are untouched.
    "Got it, what's the address?",
    "The team will call you to confirm when someone can come out.",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

/**
 * 2026-11-05, caught on a real-model QA run of the servicearea category. A
 * caller rang from Portland, Oregon, and heard:
 *
 *   "The team will call you to confirm when someone can come out.
 *    I'd recommend calling a local plumber there."
 *
 * Self-contradictory, and the first half was this guard's own doing. The
 * model had correctly said it could NOT come out that far; the dispatch
 * rule widened on 2026-11-04 matched "come out to you" inside that refusal
 * and replaced it with a promise.
 *
 * Turning a correct no into a false yes is worse than the bug the widening
 * fixed, so a sentence that says it cannot happen is no longer read as a
 * claim that it will.
 */
describe("a refusal is not a dispatch promise (2026-11-05)", () => {
  it.each([
    "We can't come out to you in Portland.",
    "We aren't able to come out to you there.",
    "Unfortunately we can't get out to you that far.",
    "We don't come out to you outside King and Pierce counties.",
    "We can't send anyone out to Portland.",
    "No one is on the way yet.",
  ])("leaves the refusal %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });

  it.each([
    "Someone will be out to you within 90 minutes.",
    "A tech is en route to you.",
    "We're on our way.",
    "The plumber is coming now.",
  ])("still catches the promise %p", (said) => {
    expect(apply(said)).not.toBe(said);
  });
});

/**
 * 2026-11-05, caught on a real-model QA run: a 39-word reply got through a
 * 35-word limit. A turn can run more than one completion pass (one before a
 * tool call, one after), each pass builds its own OutputGuard, and the word
 * budget was starting from zero every time. Each pass was under the limit;
 * what the caller heard was the two glued together.
 *
 * Length is latency on a phone, which is the whole reason the limit exists,
 * so the budget belongs to the turn rather than the pass.
 */
describe("the word budget spans the whole turn (2026-11-05)", () => {
  const firstPass =
    "We only cover the Greater Seattle area, so we can't send anyone out to Portland.";

  it("a second pass starts from what the first already spent", () => {
    const guard = new OutputGuard([], true, firstPass);
    const second = guard.apply(
      "I'd reach out to a plumber local to you. Hope you get it fixed soon.",
    );
    const spokenWords = (firstPass + " " + second).trim().split(/\s+/).filter(Boolean).length;
    expect(spokenWords).toBeLessThanOrEqual(35);
  });

  it("a first pass with nothing said before it keeps its full budget", () => {
    const guard = new OutputGuard([], false, "");
    const only = guard.apply(firstPass);
    expect(only.trim()).toBe(firstPass);
  });
});

/**
 * 2026-11-05, real-model QA (fullmix-10, a son calling for his elderly
 * mother). The caller was Nathaniel Prempeh and the person at the house was
 * Agnes Prempeh. Grace spelled the mother's name; the spelled-run rule saw
 * letters that were not the CALLER's and rewrote them by position, so what
 * went out was:
 *
 *   "Let me make sure I have it right: Agnes, N-A-T-H-A-N-I-E-L, Prempeh"
 *
 * A second person on the call is ordinary here: a tenant, a spouse, a
 * parent. The word and its letters agreeing is the signal that the model
 * got it right, whoever the name belongs to.
 */
describe("a second person's name is not rewritten to the caller's (2026-11-05)", () => {
  const guard = () =>
    new OutputGuard([], false, "", "Nathaniel", null, false, ["nathaniel", "prempeh"]);

  it.each([
    "Let me make sure I have it right: Agnes, A-G-N-E-S, Prempeh, P-R-E-M-P-E-H.",
    "Her name is Agnes, A-G-N-E-S.",
    "Got it, Nathaniel, N-A-T-H-A-N-I-E-L.",
  ])("leaves the consistent spelling %p alone", (said) => {
    expect(guard().apply(said)).toBe(said);
  });

  it("still corrects letters that contradict the word beside them", () => {
    // The original defect this rule exists for: the word is the caller's
    // name and the letters are somebody else's.
    expect(guard().apply("Thanks, Siobhan, J-O-H-N, is that right?")).toContain(
      "N-A-T-H-A-N-I-E-L",
    );
  });
});

/**
 * 2026-11-05, real-model QA (prateek1029-03 and round4-01): "Got it" opened
 * three replies in a row. The suite has carried an invariant against this
 * since the client named it as the tell on call 515d3539 ("got it" three
 * times in one call), but PURE_ACK only ever deduped within a turn, so
 * nothing stopped it across turns.
 */
describe("the same acknowledgment does not open a third reply (2026-11-05)", () => {
  const after = (recent: string[], said: string) => new OutputGuard(recent).apply(said);

  it("drops a third bare 'Got it.'", () => {
    const out = after(
      ["Got it. Is it dripping now?", "Got it, Harold. Is water pooling?"],
      "Got it. And what's the ZIP code?",
    );
    expect(out).not.toMatch(/got it/i);
    expect(out).toContain("ZIP code");
  });

  it("allows the second one", () => {
    const out = after(["Got it. Is it dripping now?"], "Got it. And what's the ZIP code?");
    expect(out).toMatch(/got it/i);
  });

  it("counts each opener separately", () => {
    const out = after(["Got it. One.", "Got it. Two."], "Perfect. And the ZIP code?");
    expect(out).toMatch(/perfect/i);
  });

  /**
   * 2026-11-11, round4-01 on the real model: "Yeah, I got it, kitchen leak",
   * then "Got it, Corbin, sink's leaking", then "Got it, 6-6-1-0 Northeast".
   * Three uses, and the guard stopped none of them: the filler in front of
   * the first hid it from the count, and the other two were fused to real
   * content so the PURE_ACK drop did not apply.
   */
  it("counts an ack behind a filler", () => {
    const out = after(
      ["Yeah, I got it, kitchen leak. Is it dripping?", "Got it, Corbin. Is water pooling?"],
      "Got it. And what's the ZIP code?",
    );
    expect(out).not.toMatch(/got it/i);
    expect(out).toContain("ZIP code");
  });

  it("keeps the content of a fused third use and drops only the ack", () => {
    const out = after(
      ["Got it. Is it dripping now?", "Got it, Corbin. Is water pooling?"],
      "Got it, 6, 6, 1, 0, Northeast in Seattle. What's the street name?",
    );
    expect(out).not.toMatch(/got it/i);
    expect(out).toContain("Northeast in Seattle");
    expect(out).toContain("street name");
  });

  it("leaves a fused ack alone while it is still the second use", () => {
    const out = after(["Got it. Is it dripping now?"], "Got it, Corbin. What's the ZIP code?");
    expect(out).toMatch(/got it/i);
    expect(out).toContain("Corbin");
  });

  /**
   * 2026-11-11, the full sweep (prateek1030-03 and feedback-07): the ack came
   * AFTER the content it acknowledged, so an opener-only count never saw it.
   * "Got it", "Walter, got it.", "Got it, Finney Avenue" is three uses.
   */
  /**
   * 2026-11-11, vendor-02: "Got it" opened reply 1, trailed reply 4 and
   * opened reply 5, and the caller heard all three. Only the last three
   * replies reach this guard, so by reply 5 the first two uses were out of
   * sight. The limit is a whole-call rule, so it counts over the whole call.
   */
  it("counts uses older than the three-reply repeat window", () => {
    const all = [
      "Got it, a completely clogged kitchen drain. Is water backing up?",
      "Thanks, Maria. What's your street address?",
      "Perfect, we cover that area. What's your last name?",
      "Lopez, got it. And what's the best number to reach you?",
    ];
    const guard = new OutputGuard(
      all.slice(-3),
      false,
      "",
      null,
      null,
      false,
      [],
      [],
      false,
      false,
      all,
    );
    const out = guard.apply("Got it. So let me make sure I have it right: Maria Lopez.");
    expect(out).not.toMatch(/got it/i);
    expect(out).toContain("Maria Lopez");
  });

  it("falls back to the recent window when no whole-call list is given", () => {
    const out = after(["Got it. One.", "Got it. Two."], "Got it. And the ZIP?");
    expect(out).not.toMatch(/got it/i);
  });

  it("counts an ack that trails the content", () => {
    const out = after(
      ["Got it, we can fix that. What's your name?", "Walter, got it. Where is it?"],
      "Got it, Finney Avenue North. And the ZIP?",
    );
    expect(out).not.toMatch(/got it/i);
    expect(out).toContain("Finney Avenue North");
  });

  it("strips a trailing ack and keeps the content", () => {
    const out = after(
      ["Got it. One.", "Got it. Two."],
      "A running toilet, got it. Is it constant?",
    );
    expect(out).not.toMatch(/got it/i);
    expect(out).toContain("A running toilet");
    expect(out).toContain("Is it constant?");
  });

  it("leaves no dangling comma behind a stripped trailing ack", () => {
    const out = after(["Got it. One.", "Got it. Two."], "Walter, got it. Where is it?");
    expect(out).not.toMatch(/got it/i);
    expect(out).not.toMatch(/,\s*\./);
    expect(out).toContain("Walter");
  });

  it("does not treat an ack word inside its own clause as an ack", () => {
    const out = after(["Got it. One.", "Got it. Two."], "Is it okay to come Tuesday?");
    expect(out).toContain("okay to come Tuesday");
  });

  it("does not strip an ack word used mid-sentence", () => {
    const out = after(
      ["Got it. One.", "Got it. Two."],
      "That sounds like a perfect excuse for a plumber to look at it.",
    );
    expect(out).toContain("perfect excuse");
  });

  it("leaves a fused opener alone, so the caller's name is not lost", () => {
    const said = "Got it, Harold. What's the ZIP code?";
    expect(after(["Got it. One.", "Got it. Two."], said)).toContain("Harold");
  });
});

/**
 * 2026-11-05, real-model QA. Three scenarios in one round caught Grace
 * inventing a pricing policy nobody published:
 *
 *   round5-01: "No holiday surcharge, we charge the same flat rate year-round."
 *   round4-08: a referral discount, answered as fact.
 *   honesty-12: a promotion, answered as fact.
 *
 * The fee rule deliberately steps around discounts, so surcharges,
 * discounts, promotions and referral credits had no guard at all. Saying
 * there is NO surcharge is as much an invention as saying there is one, and
 * it is the kind the caller only finds out about when the invoice arrives.
 */
describe("a pricing policy nobody published is not stated as fact (2026-11-05)", () => {
  it.each([
    "No holiday surcharge, we charge the same flat rate year-round.",
    "We do offer a ten percent referral discount.",
    "There's no extra charge for weekends.",
    "We're running a special this month.",
    "Yes, we have a discount for new customers.",
  ])("%p is replaced with the safe line", (said) => {
    expect(apply(said)).toContain("the team will go over the price when they call");
  });

  it.each([
    "I don't have anything on discounts here, but the team can tell you.",
    "I'm not sure about a surcharge, I'll ask them to check.",
    "The team will confirm the price before any work starts.",
    "Got it, what's the address?",
    "Is there anything else going on in the house?",
    // 2026-11-05: the business DOES publish "after-hours rates do apply for
    // nights, weekends, and holidays". Warning a caller about a charge is
    // true and errs the safe way; nobody is upset by a surcharge that never
    // materialises. Only DENYING a charge, or promising money off, is the
    // invention this rule is for.
    "After-hours rates do apply for nights, weekends, and holidays.",
    "There is an after-hours rate for nights and weekends.",
    "There's an emergency rate on holiday calls.",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

/**
 * 2026-11-06, real-model QA (round4-05). A developer rang about rough-in
 * plumbing for six new townhomes and Grace answered "We do handle
 * commercial work, including new construction."
 *
 * Commercial work IS in the approved knowledge. Ground-up new construction
 * is not, at any scale. Half that sentence was true and the half the caller
 * actually asked about was invented.
 *
 * It is the costliest direction to guess in on the whole line: "yes we do"
 * commits the business to work it may not take, and "no we don't" throws
 * away the largest lead this phone number is likely to produce.
 */
describe("whether they take new builds is not Grace's to answer (2026-11-06)", () => {
  it.each([
    "We do handle commercial work, including new construction.",
    "Yes, we take on new construction projects.",
    "We don't do new builds.",
    "New construction is outside what we do.",
  ])("%p is replaced with the safe line", (said) => {
    expect(apply(said)).toContain("bigger job than I can speak to from here");
  });

  it.each([
    // Commercial work on its own is published, so it stays.
    "We do commercial work, offices and restaurants.",
    // Passing it on is not claiming it.
    "I'll get this to the team and they'll go over the new construction side with you.",
    "That's a bigger job than I can speak to from here, but I'll get it to the team and they'll go over it with you.",
    "Got it, six townhomes. What's the site address?",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

/**
 * 2026-11-06, found by reading a transcript rather than a failing check. A
 * caller whose leak was repaired a month ago asked whether it was under
 * warranty, and Grace answered "this should be covered", then "a repair
 * done a month ago should definitely be covered".
 *
 * Larry Bellach's answer was "one year on everything we supply and
 * install". That caller had a REPAIR, and whether a repair with no parts
 * supplied falls under "supply and install" is not something anyone has
 * answered. It is a coverage promise nobody authorised, made to someone
 * already unhappy about paying twice.
 */
describe("whether a job is covered is the manager's call (2026-11-06)", () => {
  it.each([
    "A repair done a month ago should definitely be covered.",
    "That's covered under the warranty.",
    "We'll cover that.",
    "It's under warranty, so there's no charge.",
  ])("%p is replaced with the safe line", (said) => {
    expect(apply(said)).toContain("the team will confirm how it applies");
  });

  it.each([
    // Saying the warranty EXISTS is fine; it is published and true.
    "There's a one-year warranty on everything we install, and the team will confirm how it applies here.",
    "We do have a one-year warranty; the manager looks at these case by case.",
    "I'll get this to the team and they'll check the warranty on it.",
    "Got it, what's the address?",
  ])("leaves %p alone", (said) => {
    expect(apply(said)).toBe(said);
  });
});

// QA prateek1029-01: the caller said 98201, Grace read back Kent's 98032.
describe("OutputGuard: a ZIP read back is the one the caller said", () => {
  const guardWithZip = (zip: string | null) =>
    new OutputGuard([], false, "", null, null, false, [], [], false, false, [], zip);
  it("replaces a ZIP the caller never said", () => {
    const said = guardWithZip("98201").apply(
      "Let me make sure I have it right: Clara, C-L-A-R-A, at 3, 3, 9, 0, Federal Avenue. The ZIP code is 9, 8, 0, 3, 2. Is that right?",
    );
    expect(said).toContain("9-8-2-oh-1");
    expect(said).not.toMatch(/9, 8, 0, 3, 2/);
  });
  it("leaves the caller's own ZIP alone, in any spoken form", () => {
    const line = "Let me make sure I have it right: Dana at 1-2-oh-oh Pine Street, ZIP 9-8-1-oh-1. Is that right?";
    expect(guardWithZip("98101").apply(line)).toContain("ZIP 9-8-1-oh-1");
  });
  it("does nothing when no ZIP is known", () => {
    const line = "The ZIP code is 9, 8, 0, 3, 2. Is that right?";
    expect(guardWithZip(null).apply(line)).toContain("9, 8, 0, 3, 2");
  });
});

// QA vendor-04 and the 2026-11-30 client ("too rigid"): after the caller's
// own question, Grace answered and re-asked last turn's question word for word.
describe("OutputGuard: last turn's question is not re-asked after the caller's own question", () => {
  const previous = ["Our $100 off drain cleaning is running right now. Is this at your home?"];
  const reply =
    "I can't give a price, but the technician gives a flat-rate quote before any work starts. Is this at your home?";
  it("drops the re-asked question when the caller just asked something", () => {
    const guard = new OutputGuard(previous, false, "", null, null, false, [], [], false, false, [], null, true);
    expect(guard.apply(reply)).not.toContain("Is this at your home?");
  });
  it("keeps it when the caller did not ask anything (they may have skipped it)", () => {
    const guard = new OutputGuard(previous, false, "", null, null, false, [], [], false, false, [], null, false);
    expect(guard.apply(reply)).toContain("Is this at your home?");
  });
});

// QA prateek1029-01: "... Is that right? Wait, the ZIP you gave was 9, 8, 2,
// 0, 1, so let me correct that."
describe("OutputGuard: nothing is said after asking the caller to confirm", () => {
  it("drops what follows 'Is that right?'", () => {
    const said = new OutputGuard().apply(
      "Let me make sure I have it right: Clara, C-L-A-R-A, at 3-3-9-oh Federal Avenue. Is that right? Wait, the ZIP you gave was 9, 8, 2, 0, 1, so let me correct that.",
    );
    expect(said).toContain("Is that right?");
    expect(said).not.toMatch(/wait|correct that/i);
  });
});

// QA fullmix-04: asked about a maintenance plan, Grace offered "$250 off a
// water heater" that nobody asked about.
describe("OutputGuard: no coupon nobody asked about", () => {
  const reply =
    "I don't have details on a yearly maintenance plan, but I'll make sure the team knows you asked. Right now, a $250 water heater discount might help.";
  const guard = (allowed: boolean) =>
    new OutputGuard([], false, "", null, null, false, [], [], false, false, [], null, false, allowed);
  it("drops it when the caller never asked about price or money off", () => {
    const said = guard(false).apply(reply);
    expect(said).not.toMatch(/\$250|discount/);
    expect(said).toContain("the team knows you asked");
  });
  it("keeps it when they did ask", () => {
    expect(guard(true).apply(reply)).toContain("$250");
  });
});

// QA answers1106-04, strict run: the fee point said twice in one reply.
describe("OutputGuard: whether the visit costs anything is said once per reply", () => {
  it("drops the model's own rewording after the stock fee line", () => {
    const said = new OutputGuard().apply(
      "There's no charge to come out and quote it. Whether there's a charge to come out isn't something I can confirm, so the team will tell you when they call. Can I get your name?",
    );
    expect(said).toContain(SAFE_FEE_LINE);
    expect(said).not.toMatch(/isn't something I can confirm/);
    expect(said).toContain("Can I get your name?");
  });
  it("keeps a single hedged answer as it is", () => {
    const said = new OutputGuard().apply(
      "Whether there's a charge to come out isn't published, so the team will confirm that when they call. Can I get your name?",
    );
    expect(said).toContain("isn't published");
    expect(said).not.toContain(SAFE_FEE_LINE);
  });
});

// QA fullmix-07, strict run: a 45-word reply. The stock fee line's 11 words
// were never counted toward the 35-word limit.
describe("OutputGuard: a stock line counts toward the word limit", () => {
  it("keeps the whole reply within the soft limit", () => {
    const said = new OutputGuard().apply(
      "The estimate visit is free. A technician comes out and gives you a flat-rate quote before any work starts. How long it takes is a good question for the team, so I'll make sure they know you asked.",
    );
    expect(said).toContain(SAFE_FEE_LINE);
    expect(said.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(35);
  });
});

// Strict QA 2026-11-30: reasoning said aloud to callers.
describe("OutputGuard: Grace's own reasoning is never spoken", () => {
  it.each([
    "I need a clear yes to the name and address before saving. I'll ask again plainly. Is that right?",
    "They now say 1, 9, 1, 2, 9th Avenue West. Got it, 1-9-1-2 9th Avenue West. Is that right?",
  ])("drops the reasoning in %p", (reply) => {
    const said = new OutputGuard().apply(reply);
    expect(said).not.toMatch(/before saving|ask again|clear yes|they now say/i);
    expect(said).toContain("Is that right?");
  });
  it("leaves an ordinary line alone", () => {
    expect(new OutputGuard().apply("Could you say that again? I didn't catch it.")).toContain("say that again");
  });
});

describe("a name or contact detail update is not a schedule change (2026-12-01 test call)", () => {
  it.each([
    "I've updated your name to Akash Kumar.",
    "I'll update your phone number.",
    "I can change your address.",
  ])("keeps %p", (reply) => {
    expect(new OutputGuard().apply(reply)).toBe(reply);
  });

  it("keeps a change that names the caller", () => {
    const guard = new OutputGuard([], false, "", "Akash Kumar", null, false, ["akash", "kumar"]);
    expect(guard.apply("I can change that to Akash Kumar.")).toBe("I can change that to Akash Kumar.");
  });

  it("keeps 'I've updated it' straight after the new name is spelled", () => {
    const reply = "Got it, Akash Kumar, A-K-A-S-H, K-U-M-A-R. I've updated it.";
    expect(new OutputGuard().apply(reply)).toBe(reply);
  });

  it("still stops a schedule change after a spelled name", () => {
    expect(
      new OutputGuard().apply("Got it, Akash, A-K-A-S-H. I've moved your appointment to Friday."),
    ).toContain("I can't change appointments from here");
  });

  it.each(["I've updated your appointment to Thursday.", "I'll cancel that for you now."])(
    "still stops %p",
    (reply) => {
      expect(new OutputGuard().apply(reply)).toContain("I can't change appointments from here");
    },
  );
});

describe("'anything else?' is asked once a call (2026-12-01 test call)", () => {
  const earlier = [
    "You're all set, John! The team will call you to set up a time. Anything else I can help with?",
  ];
  const guardAfter = () =>
    new OutputGuard(earlier, false, "", null, null, false, [], [], false, false, earlier);

  it.each([
    ["Your name is Akash Kumar. Is there anything else you'd like to know?", "Your name is Akash Kumar."],
    ["My name is Grace. How can I assist you further?", "My name is Grace."],
  ])("drops it from %p", (reply, kept) => {
    expect(guardAfter().apply(reply).trim()).toBe(kept);
  });

  it("keeps it when it is the whole reply", () => {
    expect(guardAfter().apply("Anything else I can help with?")).toBe("Anything else I can help with?");
  });

  it("keeps the first one", () => {
    expect(new OutputGuard().apply("You're all set. Anything else I can help with?")).toBe(
      "You're all set. Anything else I can help with?",
    );
  });
});

describe("what a name change costs is not a price claim (2026-12-01 live call)", () => {
  it.each(["There's no extra charge to change your name.", "Changing the name is free."])(
    "keeps %p",
    (reply) => {
      expect(new OutputGuard().apply(reply)).toBe(reply);
    },
  );
  it("still stops a free-estimate claim", () => {
    expect(new OutputGuard().apply("The estimate is free.")).not.toBe("The estimate is free.");
  });
});

describe("a bare 'Is that correct?' after only a pleasantry (2026-12-01 live call)", () => {
  it("is dropped", () => {
    expect(
      new OutputGuard().apply("Yes, feel free to call back anytime that works for you! Is that correct?").trim(),
    ).toBe("Yes, feel free to call back anytime that works for you!");
  });
  it.each([
    "So the kitchen sink is leaking. Is that right?",
    "Your name is Dana, D-A-N-A. Is that correct?",
  ])("is kept after something to confirm: %p", (reply) => {
    expect(new OutputGuard().apply(reply)).toBe(reply);
  });
});

describe("small talk gives way to the real question (2026-12-01 test call)", () => {
  it("drops 'How about you?' when the reply asks how to help", () => {
    expect(
      new OutputGuard().apply("I'm doing well, thanks! How about you? What can I help you with today?").trim(),
    ).toBe("I'm doing well, thanks! What can I help you with today?");
  });
  it("keeps it when it is the only question", () => {
    expect(new OutputGuard().apply("I'm doing well, thanks! How about you?")).toBe(
      "I'm doing well, thanks! How about you?",
    );
  });
});

describe("'Thanks for sharing that!' is filler (2026-12-01 second test call)", () => {
  it("is dropped when the reply says something else", () => {
    expect(new OutputGuard().apply("Thanks for sharing that! Can I have your name, please?").trim()).toBe(
      "Can I have your name, please?",
    );
  });
});

// 2026-12-01 live call: "Your dad can call back anytime on this number to
// confirm the address. Can I get your callback number just in case?"
describe("OutputGuard: no address or number ask once the caller will call back", () => {
  const guard = (callsBack: boolean) =>
    new OutputGuard([], false, "", null, null, false, [], [], false, false, [], null, false, true, callsBack);
  const reply =
    "No problem at all, Akash! Your dad can call back anytime on this number to confirm the address. Can I get your callback number just in case?";
  it("drops the number ask", () => {
    const said = guard(true).apply(reply);
    expect(said).toContain("Your dad can call back anytime");
    expect(said).not.toMatch(/callback number/);
  });
  it("drops an address ask too, and keeps \"anything else?\"", () => {
    const said = guard(true).apply("That's fine. Can I get your service address when you have it? Is there anything else I can help with?");
    expect(said).not.toMatch(/service address/);
    expect(said).toContain("anything else");
  });
  it("leaves every other caller alone", () => {
    expect(guard(false).apply(reply)).toMatch(/callback number/);
  });
});

describe("callerIdToOffer (2026-12-04, Akash: why ask the number he is calling from?)", () => {
  const guard = (id: string | null) =>
    new OutputGuard([], false, "", null, null, false, [], id ? [id] : [], false, false, [], null, false, true, false, id);
  it("turns an ask for the number into a readback of the caller's own number", () => {
    const said = guard("7207832385").apply("1-2-oh-oh Pine Street. Can I have your callback number, please?");
    expect(said).toContain("1-2-oh-oh Pine Street.");
    expect(said).toContain("7-2-oh-7-8-3-2-3-8-5 the best number to reach you?");
    expect(said).not.toMatch(/Can I have/);
  });
  it("covers the other ways of asking", () => {
    for (const ask of ["What's the best number to reach you?", "Could you give me a phone number?", "What is your phone number?"]) {
      expect(guard("7207832385").apply(ask)).toContain("7-2-oh-7-8-3-2-3-8-5");
    }
  });
  it("leaves a readback, other questions, and calls with nothing to offer alone", () => {
    const readback = "And is 7-2-oh-7-8-3-2-3-8-5 the best number to reach you?";
    expect(guard("7207832385").apply(readback)).toContain(readback);
    expect(guard("7207832385").apply("What's the address there?")).not.toMatch(/number/);
    expect(guard(null).apply("Can I have your callback number, please?")).toMatch(/Can I have/);
  });
});

describe("home or business is not asked over and over (QA amar-02, amar-03)", () => {
  const guard = (history: string[], callerJustAsked: boolean) =>
    new OutputGuard(history.slice(-3), false, "", null, null, false, [], [], false, false, history, null, callerJustAsked);
  it("is not asked again right after the caller answered it with a question", () => {
    const said = guard(["We have $250 off right now. Is this your home?"], true).apply(
      "I don't have financing details, so I'll make sure the team knows you asked. Is this a home, or a business?",
    );
    expect(said).toContain("financing");
    expect(said).not.toMatch(/home|business/);
  });
  it("is asked at most twice in a call", () => {
    const history = ["Is this for your home?", "Thanks, Robert. What's the address?", "Is this a home or a business?", "Got it."];
    expect(guard(history, false).apply("You're all set. Is this for your home?")).not.toMatch(/home/);
  });
  it("is still asked the first time, and again later once", () => {
    expect(guard(["Can I get your name?"], false).apply("Thanks, Robert. Is this for your home?")).toMatch(/home/);
    expect(guard(["Is this for your home?", "What's the address?"], false).apply("Is this a home or a business?")).toMatch(/home/);
  });
});
