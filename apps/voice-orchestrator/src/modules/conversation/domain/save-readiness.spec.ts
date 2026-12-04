import {
  callbackNumberNote,
  isHardEmergency,
  leadProblemBlockedReason,
  saveBlockedReason,
  shouldNudgeForCallbackNumber,
  spokenPhoneDigits,
  readsBackStreet,
  withDigitHouseNumber,
  zipMissingNote,
  NUMBER_ASKED,
  saveCannotSucceedYet,
  addressAsGivenNote,
  numberDeclinedNote,
  zipDisputedNote,
  spokenNumberNotReadBack,
} from "./save-readiness";

const asked = "Is the number you're calling from the best number to reach you?";
const base = {
  callerTexts: [] as string[],
  agentTexts: [asked] as string[],
  address: undefined,
  phone: "+12065550147",
};

describe("saveBlockedReason (client feedback: no submitting before name and address)", () => {
  it("blocks a routine call that has no street address yet", () => {
    const result = saveBlockedReason({
      ...base,
      callerTexts: ["my name is Tom and my sink is clogged"],
    });
    expect(result?.error).toBe("address_needed");
  });

  it("blocks when the caller gave a street but the save omitted it, so it is never lost", () => {
    const result = saveBlockedReason({
      ...base,
      callerTexts: ["it's 1200 Pine Street, Seattle"],
    });
    expect(result?.error).toBe("address_not_passed");
  });

  it("blocks a save when the address was given but not read back to the caller", () => {
    expect(
      saveBlockedReason({
        ...base,
        callerTexts: ["it's 1200 Pine Street, Seattle"],
        address: { street: "1200 Pine Street" },
      })?.error,
    ).toBe("address_not_confirmed");
  });

  it("allows the save once the street is given, passed in, and read back", () => {
    expect(
      saveBlockedReason({
        ...base,
        callerTexts: ["it's 1200 Pine Street, Seattle"],
        agentTexts: [...base.agentTexts, "So that's 1200 Pine Street, Seattle?"],
        address: { street: "1200 Pine Street" },
      }),
    ).toBeNull();
  });

  describe("the name is spelled back before it is saved (Akash's test call, 2026-10-23)", () => {
    const ready = {
      ...base,
      callerTexts: ["it's 1200 Pine Street, Seattle", "yes my name is pigeon stink"],
      address: { street: "1200 Pine Street" },
      name: { first: "Pigeon", last: "Stink" },
    };
    const readback = "So that's 1200 Pine Street, Seattle?";

    it("refuses a name heard once and never spelled back", () => {
      expect(
        saveBlockedReason({ ...ready, agentTexts: [...base.agentTexts, readback] })?.error,
      ).toBe("name_not_read_back");
    });

    it("spelling it in the same reply as the save does not count", () => {
      const sameTurn = "You're all set, Pigeon, P-I-G-E-O-N.";
      expect(
        saveBlockedReason({
          ...ready,
          agentTexts: [...base.agentTexts, readback, sameTurn],
          priorAgentTexts: [...base.agentTexts, readback],
        })?.error,
      ).toBe("name_not_read_back");
    });

    it("2026-12-01 live call: \"that's A-K-A-S-H\" counts, the 's of that's is not a letter", () => {
      const texts = [
        ...base.agentTexts,
        readback,
        "Thanks, Akash! Just to confirm, that's A-K-A-S-H, last name K-U-M-A-R Y-A-T-H-A-V. Is that correct?",
      ];
      expect(
        saveBlockedReason({
          ...ready,
          callerTexts: [...ready.callerTexts, "my name is akash kumar yathav"],
          name: { first: "Akash", last: "Kumar Yadav" },
          agentTexts: texts,
          priorAgentTexts: texts,
        }),
      ).toBeNull();
    });

    it("allows it once Grace spelled it in an earlier reply, or the caller spelled it", () => {
      const spelled = "So that's Pigeon, P-I-G-E-O-N, Stink, at 1200 Pine Street?";
      expect(
        saveBlockedReason({
          ...ready,
          agentTexts: [...base.agentTexts, spelled],
          priorAgentTexts: [...base.agentTexts, spelled],
        }),
      ).toBeNull();
      expect(
        saveBlockedReason({
          ...ready,
          callerTexts: [...ready.callerTexts, "p i g e o n, s t i n k"],
          agentTexts: [...base.agentTexts, readback],
        }),
      ).toBeNull();
    });
  });

  it("never holds up a real emergency", () => {
    expect(
      saveBlockedReason({ ...base, callerTexts: ["a pipe burst and water is everywhere"] }),
    ).toBeNull();
    expect(
      saveBlockedReason({ ...base, callerTexts: ["it kinda smells like gas in here"] }),
    ).toBeNull();
  });

  it("does not treat an ordinary drip as an emergency", () => {
    expect(
      saveBlockedReason({ ...base, callerTexts: ["my faucet is leaking a little"] })?.error,
    ).toBe("address_needed");
  });

  it("lets a caller who declines to give an address through", () => {
    expect(
      saveBlockedReason({
        ...base,
        callerTexts: ["I'd rather not give my address over the phone"],
      }),
    ).toBeNull();
  });

  it("lets the call through after the address was asked for three times", () => {
    expect(
      saveBlockedReason({
        ...base,
        callerTexts: ["clogged sink", "just send someone"],
        agentTexts: [
          "What's your address?",
          "Sorry, what's the street address?",
          "And the address?",
          asked,
        ],
      }),
    ).toBeNull();
    expect(
      saveBlockedReason({
        ...base,
        callerTexts: ["clogged sink"],
        agentTexts: ["What's your address?", asked],
      })?.error,
    ).toBe("address_needed");
  });

  describe("callback number (client feedback: number never confirmed, a changed number ignored)", () => {
    const withAddress = {
      ...base,
      callerTexts: ["it's 1200 Pine Street, Seattle"],
      agentTexts: [...base.agentTexts, "So that's 1200 Pine Street?"],
      address: { street: "1200 Pine Street" },
    };

    it("blocks a save when the callback number was never asked about", () => {
      const result = saveBlockedReason({
        ...withAddress,
        agentTexts: ["What's your address?", "So that's 1200 Pine Street?"],
      });
      expect(result?.error).toBe("callback_number_not_confirmed");
    });

    it("allows the save once the number was asked about", () => {
      expect(saveBlockedReason(withAddress)).toBeNull();
    });

    it("forces the number the caller actually said, spoken digits included, over caller ID", () => {
      const result = saveBlockedReason({
        ...withAddress,
        callerTexts: [
          "it's 1200 Pine Street",
          "call me on two zero six five five five zero one eight four",
        ],
        phone: "+15554273090", // the caller ID the model wrongly preferred
      });
      expect(result?.error).toBe("phone_differs_from_what_caller_said");
      expect(result?.detail).toContain("206-555-0184");
      expect(result?.detail).toContain("read it back to them");
    });

    it("does not ask for the number to be read back again when it already was (Round 4 script 10)", () => {
      const result = saveBlockedReason({
        ...withAddress,
        agentTexts: [
          "What's your address?",
          "So that's 1200 Pine Street?",
          "And is 2-0-6-5-5-5-0-1-8-4 the best number to reach you?",
        ],
        callerTexts: [
          "it's 1200 Pine Street",
          "call me on two zero six five five five zero one eight four",
        ],
        phone: "+15554273090",
      });
      expect(result?.error).toBe("phone_differs_from_what_caller_said");
      expect(result?.detail).toContain("+12065550184");
      expect(result?.detail).toContain("Do not read it back");
    });

    it("accepts the save when the phone passed matches the number the caller said", () => {
      expect(
        saveBlockedReason({
          ...withAddress,
          agentTexts: [
            "What's your address?",
            "So that's 1200 Pine Street?",
            "So that's 2-0-6-5-5-5-0-1-8-4?",
          ],
          callerTexts: ["it's 1200 Pine Street", "my number is (206) 555-0184"],
          phone: "+12065550184",
        }),
      ).toBeNull();
    });

    it("does not hold up a real emergency for the confirmation, but still uses a number the caller gave", () => {
      expect(
        saveBlockedReason({
          ...base,
          agentTexts: [],
          callerTexts: ["a pipe burst and water is everywhere"],
        }),
      ).toBeNull();
      expect(
        saveBlockedReason({
          ...base,
          callerTexts: ["a pipe burst", "call me on 206 555 0184"],
          phone: "+12065550147",
        })?.error,
      ).toBe("phone_differs_from_what_caller_said");
    });
  });
});

describe("shouldNudgeForCallbackNumber (client feedback: ask the callback number, alone, once)", () => {
  const base2 = {
    callerTexts: ["my toilet runs", "it's 1200 Pine Street, Seattle 98101"],
    agentTexts: [
      "Can I get your name?",
      "What's your address?",
      "So that's 1200 Pine Street, Seattle?",
    ],
  };

  /**
   * The QA 2026-10-13 version of this waited for Grace to have read the
   * address back first. That precondition went with the mid-call readback it
   * was waiting on (2026-10-22, client call: confirm the address once at the
   * end): this note now DOES the readback, so waiting for one would deadlock
   * and the call would never reach any confirmation at all.
   */
  it("no longer waits for a read-back that now happens inside this note", () => {
    expect(
      shouldNudgeForCallbackNumber({
        ...base2,
        agentTexts: ["Can I get your name?", "What's your address?"],
      }),
    ).toBe(true);
  });

  it("QA 2026-10-13: waits until the caller's name is known, so it never fires on a caller's opening line", () => {
    expect(
      shouldNudgeForCallbackNumber({
        callerTexts: ["my kitchen sink is leaking, I'm at 1201 South 56th Place, Seattle"],
        agentTexts: [],
      }),
    ).toBe(false);
  });

  it("nudges once the address is in and the number was never asked about", () => {
    expect(shouldNudgeForCallbackNumber(base2)).toBe(true);
  });

  it("does not nudge before an address, after the number was asked, when the caller gave a number, once saved, or in an emergency", () => {
    expect(shouldNudgeForCallbackNumber({ ...base2, callerTexts: ["my toilet runs"] })).toBe(false);
    expect(
      shouldNudgeForCallbackNumber({
        ...base2,
        agentTexts: [...base2.agentTexts, "Is this the best number to reach you?"],
      }),
    ).toBe(false);
    expect(
      shouldNudgeForCallbackNumber({
        ...base2,
        callerTexts: [...base2.callerTexts, "call me on 206 555 0147"],
      }),
    ).toBe(false);
    expect(shouldNudgeForCallbackNumber({ ...base2, customerId: "c1" })).toBe(false);
    expect(
      shouldNudgeForCallbackNumber({
        ...base2,
        callerTexts: ["a pipe burst", "it's 1200 Pine Street"],
      }),
    ).toBe(false);
  });
});

describe("client feedback (Prateek, 2026-10-09): an address given early in a long call still counts", () => {
  const early = ["my name is pratik", "the address is 42 Maple Street, Atlanta 30301"];
  const later = Array.from({ length: 14 }, (_, i) => `answer number ${i + 1}`);

  it("does not refuse the save as address_needed when the street came more than 12 replies ago", () => {
    const result = saveBlockedReason({
      ...base,
      callerTexts: [...early, ...later],
      agentTexts: [...base.agentTexts, "So that's 42 Maple Street, Atlanta?"],
      address: { street: "42 Maple Street" },
    });
    expect(result).toBeNull();
  });

  it("does not nag for the callback number as if no address existed", () => {
    expect(
      shouldNudgeForCallbackNumber({
        callerTexts: [...early, ...later],
        agentTexts: ["So that's 42 Maple Street, Atlanta?"],
      }),
    ).toBe(true);
  });

  it("tells the model to keep everything else when it does refuse", () => {
    const result = saveBlockedReason({ ...base, callerTexts: ["my sink is clogged"] });
    expect(result?.detail).toContain("do not ask for it again");
  });
});

describe("2026-10-14: an address Grace read back is accepted even when spoken in words", () => {
  it("does not refuse a confirmed address the parser could not read", () => {
    expect(
      saveBlockedReason({
        callerTexts: [
          "sixty one two zero one hundred forty eight drive northeast",
          "redmond 98052",
          "yes",
        ],
        agentTexts: [
          "Is the number you're calling from the best?",
          "So that's 6120 148th Drive Northeast, Redmond?",
        ],
        address: {
          street: "6120 148th Drive Northeast",
          city: "Redmond",
          state: "WA",
          zip: "98052",
        },
        phone: "+18722784999",
      }),
    ).toBeNull();
  });

  it("still refuses an address that was never read back or given", () => {
    expect(
      saveBlockedReason({
        callerTexts: ["my sink is clogged"],
        agentTexts: ["Is the number you're calling from the best?"],
        address: { street: "6120 148th Drive Northeast" },
        phone: "+18722784999",
      })?.error,
    ).toBe("address_needed");
  });
});

/**
 * 2026-10-22 tester call: "I didn't give any issue or problem at all, it just
 * took the name and address and said you are all set, without even asking the
 * problem." Every other part of a complete request had a gate; the reason for
 * the call had none.
 */
describe("leadProblemBlockedReason", () => {
  const askedTwice = ["So what's going on?", "And what's the problem exactly?"];

  it("blocks a lead when the caller never said what was wrong", () => {
    expect(
      leadProblemBlockedReason({
        callerTexts: ["my name is akash", "it's 4512 maple street, 98032", "yes that's right"],
        agentTexts: ["Can I get your name?"],
      })?.error,
    ).toBe("problem_not_described");
  });

  it.each([
    "my kitchen sink is leaking",
    "the toilet is backed up",
    "no hot water since yesterday",
    "I need someone to look at my water heater",
    "nobody showed up for my appointment",
    "I just need a quote",
  ])("allows the save once the caller has said %p", (said) => {
    expect(leadProblemBlockedReason({ callerTexts: [said], agentTexts: [] })).toBeNull();
  });

  it("never traps a caller who cannot say what is wrong", () => {
    expect(
      leadProblemBlockedReason({
        callerTexts: ["I don't know, I just need someone to come look"],
        agentTexts: [],
      }),
    ).toBeNull();
  });

  it("gives up after asking twice rather than looping", () => {
    expect(
      leadProblemBlockedReason({ callerTexts: ["my name is akash"], agentTexts: askedTwice }),
    ).toBeNull();
  });

  it("never blocks a clear emergency, where speed wins", () => {
    expect(
      leadProblemBlockedReason({
        callerTexts: ["there's water everywhere"],
        agentTexts: [],
      }),
    ).toBeNull();
  });
});

/**
 * 2026-10-22, Akash: "instead of asking in between to recheck the details,
 * can he just confirm that details at the end of the call?" The name's
 * letters were read back mid-intake and the number was its own turn.
 */
describe("the closing confirmation", () => {
  /**
   * 2026-10-23, client decision: two short questions instead of one line. A
   * caller said of the one-line version "how can I understand if you speak
   * the address and number at once".
   */
  it("first asks about the name and the address only, with no phone number", () => {
    const note = callbackNumberNote(
      "+12065550147",
      { spelled: ["tom"], stated: "Tom" },
      { street: "4512 maple street", zip: "98032" },
    );
    expect(note).toContain("T-O-M");
    expect(note).toContain("4-5-1-2 maple street");
    expect(note).toContain("ZIP 9-8-oh-3-2");
    expect(note).toContain("ONLY the first");
    expect(note).not.toContain("206-555-0147");
  });

  it("2026-10-24, Yash: hands Grace the line, with the last name spelled too", () => {
    const note = callbackNumberNote(
      "+12065550147",
      { spelled: null, stated: "Richard Mason" },
      { street: "1450 westlake avenue", zip: "98901" },
    );
    expect(note).toContain(
      '"Let me make sure I have it right: Richard, R-I-C-H-A-R-D, Mason, M-A-S-O-N, at 1-4-5-oh westlake avenue, ZIP 9-8-9-oh-1. Is that right?"',
    );
  });

  it("then, once Grace has read those back, asks about the number on its own", () => {
    const note = callbackNumberNote(
      "+12065550147",
      { spelled: ["tom"], stated: "Tom" },
      { street: "4512 maple street", zip: "98032" },
      [
        "Let me make sure I have it right: Tom, T-O-M, at 4-5-1-2 Maple Street, ZIP 9-8-oh-3-2. Is that right?",
      ],
    );
    expect(note).toContain("206-555-0147");
    expect(note).toContain("ONE thing");
    expect(note).not.toContain("4-5-1-2");
  });

  it("with no street, the name's spelling is the whole first question", () => {
    const name = { spelled: null, stated: "Omar" };
    expect(callbackNumberNote("+12065550147", name, { street: null, zip: null })).toContain(
      "ONLY the first",
    );
    expect(
      callbackNumberNote("+12065550147", name, { street: null, zip: null }, [
        "So that's Omar, O-M-A-R?",
      ]),
    ).toContain("206-555-0147");
  });

  it("uses the spelled letters when the caller spelled their name", () => {
    const note = callbackNumberNote("+12065550147", {
      spelled: ["siobhan", "okonkwo"],
      stated: "Siobhan Okonkwo",
    });
    expect(note).toContain("Siobhan, S-I-O-B-H-A-N, Okonkwo, O-K-O-N-K-W-O");
  });

  /**
   * The reverse of what this asserted before 2026-10-22. The address used to
   * be confirmed when it was taken and then explicitly NOT repeated here;
   * the client asked for the opposite, so this is the one place it is read
   * back, and it must say so.
   */
  it("is the only place the address is confirmed, and says so", () => {
    const note = callbackNumberNote(
      "+12065550147",
      { spelled: null, stated: "Tom" },
      { street: "4512 maple street", zip: null },
    );
    expect(note).toContain("ONLY time the name and address are confirmed");
    expect(note).toContain("4-5-1-2 maple street");
  });

  it("confirms the number alone when there is no name to confirm", () => {
    const note = callbackNumberNote("+12065550147", { spelled: null, stated: null });
    expect(note).toContain("confirms ONE thing");
    expect(note).toContain("206-555-0147");
  });
});

/**
 * 2026-10-22, reviewing the whole tester backlog: "I mentioned that there's
 * an active overflow still and asked that can someone come today but it just
 * gives a generic response."
 *
 * Every other list that decides urgency already carried "overflow"; this one
 * did not, so an active overflow was the single phrasing that would not
 * relax the save gate for speed.
 */
describe("an active overflow counts as an emergency", () => {
  it.each([
    ["there is an active overflow still"],
    ["the toilet is overflowing right now"],
    ["it overflowed all over the floor"],
  ])("treats %p as a hard emergency", (said) => {
    expect(isHardEmergency([said])).toBe(true);
  });

  it("still does not treat an ordinary drip as one", () => {
    expect(isHardEmergency(["my water heater is leaking a little"])).toBe(false);
  });
});

/**
 * 2026-10-23 client calls: Grace asked for the callback number in words the
 * check did not know, the save was refused as "callback number not
 * confirmed", and she asked the same caller again. Twice, in two calls.
 */
describe("the callback question is recognized however Grace phrases it", () => {
  it.each([
    [
      "[slowly] Got it! Is the number you're calling from, 8-7-2-2-7-8-4-9-9-9, the best one to reach you?",
    ],
    [
      "Thanks, Omar Hadad. [slowly] Is the number we're talking on the best one to reach you, 8-7-2-2-7-8-4-9-9-9?",
    ],
  ])("counts %p as asking", (agentText) => {
    expect(NUMBER_ASKED.test(agentText)).toBe(true);
  });
});

/** 2026-10-23 client call: the address was read back with "ZIP unknown" while the caller was still giving it. */
describe("zipMissingNote", () => {
  const named = [
    "my name is nora kessler",
    "the house number is one seven four eight",
    "westlake avenue unit four",
  ];

  it("asks for the ZIP before anything is read back", () => {
    expect(
      zipMissingNote({ callerTexts: named, agentTexts: ["What's the street name?"] }),
    ).toContain("ask for the ZIP code");
    expect(
      shouldNudgeForCallbackNumber({ callerTexts: named, agentTexts: ["What's your name?"] }),
    ).toBe(false);
  });

  it("stops once the ZIP is given, in or out of the area", () => {
    expect(
      zipMissingNote({ callerTexts: [...named, "nine eight one two one"], agentTexts: [] }),
    ).toBeNull();
    expect(zipMissingNote({ callerTexts: [...named, "it's 30301"], agentTexts: [] })).toBeNull();
  });

  it("asks only once, and not after the caller says they don't know it", () => {
    expect(
      zipMissingNote({
        callerTexts: [...named, "in seattle"],
        agentTexts: ["What's the ZIP code?"],
      }),
    ).toBeNull();
    expect(
      zipMissingNote({ callerTexts: [...named, "i don't know the zip"], agentTexts: [] }),
    ).toBeNull();
  });
});

/** QA 2026-10-23 (feedback-15): a new number was saved without ever being said back. */
describe("a number the caller gives is read back before it is saved", () => {
  const args = {
    callerTexts: ["it's 1200 Pine Street, Seattle 98101", "please call me on 206 555 0147 instead"],
    address: { street: "1200 Pine Street" },
    phone: "+12065550147",
  };

  it("refuses the save until Grace has said the new number back", () => {
    expect(
      saveBlockedReason({
        ...args,
        agentTexts: ["Let me make sure I have it right: 1-2-oh-oh Pine Street. Is that right?"],
      })?.error,
    ).toBe("new_callback_number_not_read_back");
  });

  it("accepts it once she has, however she wrote the digits", () => {
    expect(
      saveBlockedReason({
        ...args,
        agentTexts: [
          "Let me make sure I have it right: 1-2-oh-oh Pine Street. Is that right?",
          "Got it, 2-0-6-5-5-5-oh-1-4-7. Is that right?",
        ],
      }),
    ).toBeNull();
  });
});

/** 2026-10-23 live call: these were not recognized, the save was refused five times, and nothing was saved. */
describe("more ways of asking for the callback number", () => {
  it.each([
    ["Thanks, Peter. Just to confirm, is the number you called from the best way to reach you?"],
    ["Is there a different number you'd like me to use, or is the one you called from the best?"],
  ])("counts %p", (text) => {
    expect(NUMBER_ASKED.test(text)).toBe(true);
  });
});

/** 2026-10-23 live calls: the confirmation steps as they really went. */
describe("the closing confirmation holds whatever order Grace takes it in", () => {
  it("Peter: the address read back without the name in the same breath completes the first step", () => {
    const note = callbackNumberNote(
      "+18722784999",
      { spelled: null, stated: "Peter Parker" },
      { street: "3015 south jackson street", zip: "98114" },
      [
        "Thanks, Peter! Can you provide your street address, please?",
        "Got it. Let me confirm your address: 3-oh-1-5 South Jackson Street, Seattle, Washington, ZIP 98114. Is that right?",
      ],
    );
    expect(note).toContain("872-278-4999");
    expect(note).not.toContain("ONLY the first");
  });

  it("Mary Jane: echoing the house number while asking for the street is not a readback", () => {
    expect(
      readsBackStreet(
        "What's the street name for twelve fifteen?",
        "1215 north ninety second street",
        null,
      ),
    ).toBe(false);
    expect(
      readsBackStreet(
        "Let me make sure I have it right: Mary Jane, at 1-2-1-5 North Ninety Second Street, ZIP 9-8-1-oh-3.",
        "1215 north ninety second street",
        "98103",
      ),
    ).toBe(true);
  });

  it("Akash 12-04: a street saved as Grace reads it (1-8-oh-oh) counts as read back", () => {
    const readback = "I still have the address as 1-8-oh-oh Pine Street, Seattle, WA 98101. Is that correct?";
    expect(readsBackStreet(readback, "1-8-oh-oh Pine Street", "98101")).toBe(true);
    expect(readsBackStreet(readback, "1-2-oh-oh Pine Street", "98101")).toBe(false);
    expect(withDigitHouseNumber("1-2-oh-oh")).toBe("1200");
    expect(withDigitHouseNumber("1200")).toBe("1200");
    expect(withDigitHouseNumber("north-west")).toBe("north-west");
    expect(
      saveBlockedReason({
        ...base,
        callerTexts: ["that's starting one two double zero pine street", "yes"],
        agentTexts: ["1-2-oh-oh Pine Street. Is the ZIP code still 98101?"],
        address: { street: "1-2-oh-oh Pine Street", city: "Seattle", state: "WA", zip: "98101" },
      })?.error,
    ).not.toBe("address_not_confirmed");
  });

  it("a numbered street said in words counts when read back in digits", () => {
    const street = "1250 north ninety second street";
    expect(readsBackStreet("Got it, 1-2-5-0 North 92nd Street.", street, null)).toBe(true);
    expect(readsBackStreet("Got it, 1-2-5-0 North 45th Street.", street, null)).toBe(false);
    expect(readsBackStreet("Got it, 1-2-1-5 North 92nd Street.", street, null)).toBe(false);
    expect(readsBackStreet("So 4-4-1-0 23rd Avenue?", "4410 twenty third avenue", null)).toBe(true);
  });

  it("Mary Jane: asking for the number first does not skip the name and address", () => {
    const args = {
      callerTexts: [
        "the morning when i went there for a bath the water heater was not heating the water",
        "yeah sure it's mary jane",
        "the address is twelve fifteen",
        "north ninety second street seattle washington ninety second street",
        "seattle washington nine eight one zero three",
      ],
      agentTexts: [
        "Got it, your water heater isn't heating water. Can I have your name, please?",
        "Got it, Mary Jane. What's the street address for the water heater?",
        "What's the street name for twelve fifteen?",
        "Mary Jane, is this number you're calling from, 8-7-2-2-7-8-4-9-9-9, the best number to reach you?",
      ],
    };
    expect(shouldNudgeForCallbackNumber(args)).toBe(true);
    expect(
      saveBlockedReason({
        ...args,
        address: { street: "1215 North Ninety Second Street", zip: "98103" },
      })?.error,
    ).toBe("address_not_confirmed");
  });

  it("Sarah: the number question never tells Grace to save on the same turn", () => {
    const note = callbackNumberNote(
      "+18722784999",
      { spelled: null, stated: "Sarah Miller" },
      { street: "200 northwest fiftieth street", zip: "98101" },
      [
        "Let me make sure I have it right: Sarah, S-A-R-A-H, Miller, at 2-oh-oh Northwest Fiftieth Street, ZIP 9-8-1-0-1. Is that right?",
      ],
    );
    expect(note).toContain("Do not save on this turn");
    expect(note).not.toContain("Then save");
  });
});

/** 2026-10-23 live call: a missed appointment could not be saved, "the caller never said what was wrong". */
describe("a missed appointment is a reason to call", () => {
  it.each([
    [
      "hi this is victor and i'm calling back because i had a technician scheduled for yesterday afternoon and nobody showed up or called",
    ],
    ["the plumber never came"],
    ["no one showed up yesterday"],
  ])("%p", (said) => {
    expect(leadProblemBlockedReason({ callerTexts: [said], agentTexts: [] })).toBeNull();
  });
});

describe("spokenPhoneDigits (2026-10-26 live test)", () => {
  it("a number with a digit lost is not taken as a number", () => {
    expect(
      spokenPhoneDigits(["it's plus one eight seven two seven eight four nine nine nine"]),
    ).toBeNull();
  });

  it.each([
    ["it's plus one eight seven two two seven eight four nine nine nine", "8722784999"],
    ["call me at 206 555 0147", "2065550147"],
    ["one two zero six five five five zero one four seven", "2065550147"],
  ])("%p is %p", (said, digits) => {
    expect(spokenPhoneDigits([said])).toBe(digits);
  });
});

/** The client's Round 4 script 10: a property manager gives the tenant's number too. */
describe("spokenPhoneDigits: someone else's number", () => {
  const manager =
    "montgomery achebe a c h e b e two zero six seven seven one five five eight three the full address is forty four twenty south holly street";

  it.each([
    "the tenant at that unit is named oliver brantley he'll be the one home his number is two zero six two two zero four four seven one",
    "the tenant's number is 206 220 4471",
    "you can reach her at 206 220 4471 she'll let them in",
  ])("the caller's own number is kept after %p", (later) => {
    expect(spokenPhoneDigits([manager, later])).toBe("2067715583");
  });

  it("a caller's own number is still taken", () => {
    expect(spokenPhoneDigits([manager, "actually my number is 206 220 4471"])).toBe("2062204471");
  });
});

describe("saveCannotSucceedYet (2026-12-01 test call: five refused saves)", () => {
  it("is address_needed before any street is given", () => {
    expect(
      saveCannotSucceedYet(["my kitchen pipes are leaking", "my name is john akash"], [
        "Can I have your name, please?",
      ]),
    ).toBe("address_needed");
  });

  it("is callback_number_not_confirmed once the street is known but the number was never asked", () => {
    expect(
      saveCannotSucceedYet(["my name is john akash", "it's 1234 main street seattle 98103"], [
        "What's the service address?",
      ]),
    ).toBe("callback_number_not_confirmed");
  });

  it("is null once the street is known and the number was asked", () => {
    expect(
      saveCannotSucceedYet(["it's 1234 main street seattle 98103", "yes"], [
        "Is 2-0-6-5-5-5-0-1-4-7 the best number to reach you?",
      ]),
    ).toBeNull();
  });

  it("is null when Grace has said a street back, even if the caller's words did not parse", () => {
    expect(
      saveCannotSucceedYet(["fifty three one two one hundred fifty six drive northeast"], [
        "Just to confirm, that's 5312 156th Drive Northeast?",
        "Is 2-0-6-5-5-5-0-1-4-7 the best number to reach you?",
      ]),
    ).toBeNull();
  });

  it("is null in a real emergency", () => {
    expect(saveCannotSucceedYet(["there's water pouring through the ceiling"], [])).toBeNull();
  });

  it("is null after the address was asked three times", () => {
    const asked = "What's the street address for the visit?";
    expect(
      saveCannotSucceedYet(["near the cashew store"], [
        asked,
        asked,
        asked,
        "Is 2-0-6-5-5-5-0-1-4-7 the best number to reach you?",
      ]),
    ).toBeNull();
  });
});

describe("addressAsGivenNote (2026-12-01 test call: the address asked three times)", () => {
  const caller = [
    "my kitchen pipes are leaking",
    "my name is john akash",
    "nineteen by twelve",
    "seattle",
    "six telaknagar",
  ];
  const agent = [
    "Can I have your name, please?",
    "Thanks, John! Can you please provide the street address where the inspection is needed?",
    "I need the full street address, including the street name. Can you provide that?",
  ];
  const readback =
    "I have the address as 19/12, 6 Telaknagar, near the cashew store, Seattle. Is that right?";

  it("after two asks, says it back in the caller's words instead of asking again", () => {
    expect(addressAsGivenNote(caller, agent)).toContain('"I have the address as"');
  });

  it("not after one ask", () => {
    expect(addressAsGivenNote(caller.slice(0, 4), agent.slice(0, 2))).toBeNull();
  });

  it("not once it has been said back", () => {
    expect(addressAsGivenNote([...caller, "yes"], [...agent, readback])).toBeNull();
  });

  it("not for an address the parser understands", () => {
    expect(addressAsGivenNote(["it's 1234 main street"], agent)).toBeNull();
  });

  it("lets the save through once the caller's words were said back", () => {
    const blocked = saveBlockedReason({
      callerTexts: [...caller, "yes"],
      agentTexts: [...agent, readback],
      address: { street: "19/12 Telaknagar near the cashew store", city: "Seattle" },
    });
    expect(blocked?.error).not.toBe("address_needed");
    expect(saveCannotSucceedYet([...caller, "yes"], [...agent, readback])).not.toBe(
      "address_needed",
    );
  });
});

describe("numberDeclinedNote (2026-12-01 test call: a no to the number was skipped)", () => {
  const asked =
    "[slowly] Just to confirm, is the number you're calling from, 7-2-oh-7-8-3-2-3-8-5, the best one to reach you?";

  it.each(["no", "nope", "no that's not the best one", "not that number"])(
    "asks for the right number after %p",
    (said) => {
      expect(numberDeclinedNote(said, asked)).toContain("ask what the best number");
    },
  );

  it.each(["yes", "no no yes it's fine", "no use two oh six five five five oh one four seven", "no 2065550147"])(
    "says nothing after %p",
    (said) => {
      expect(numberDeclinedNote(said, asked)).toBeNull();
    },
  );

  it("says nothing when the last question was not about the number", () => {
    expect(numberDeclinedNote("no", "Is the leak still going right now?")).toBeNull();
  });
});

describe("addressAsGivenNote waits for real address words (2026-12-01 live call)", () => {
  const agent = [
    "Got it, Akash. What's the service address where you need help?",
    "Sure, I have that as P-R-A-T-E-E-K. What's the service address?",
  ];
  it("not when no address was given at all", () => {
    expect(
      addressAsGivenNote(["my name is akash kumar yadav", "can i just change my name to prateek dividi", "what's my name"], agent),
    ).toBeNull();
  });
  it("not when the caller is asking something", () => {
    expect(addressAsGivenNote(["nineteen by twelve", "what's my name"], agent)).toBeNull();
  });
  // 2026-12-01 14:25 live call: "I have the address as Blumpton", twice.
  const blumpton = {
    caller: [
      "so i have some like i just wanted to know about it all for blumpton",
      "my name is akash kumar yathav",
      "will it be fine if if my dad will just call you after like three minutes and he will just confirm you the like a great street address and everything will it be fine",
      "and i just wanted to know the price or like approximate estimate of that water heater",
    ],
    agent: [
      "Got it, Akash Kumar Yadav, Y-A-D-A-V. Now, can I get your service address, please?",
      "No problem at all, Akash! Your dad can call back anytime on this number to confirm the address. Can I get your callback number just in case?",
    ],
  };
  it("not when the caller said someone will call back with the address", () => {
    expect(addressAsGivenNote(blumpton.caller, blumpton.agent)).toBeNull();
  });
  it("\"three minutes\" is not a house number", () => {
    expect(
      addressAsGivenNote(
        ["somewhere near the market", "give me like three minutes let me think about it"],
        agent,
      ),
    ).toBeNull();
  });
  it("still reads back a real address given in words", () => {
    expect(
      addressAsGivenNote(["nineteen by twelve", "six telaknagar near the cashew store seattle"], agent),
    ).not.toBeNull();
  });
});

describe("a caller who will call back can be saved without an address (2026-12-01)", () => {
  const caller = [
    "issues in my water heater and i just wanted to be like replaced",
    "my name is amardeep singh",
    "can i just call you like after some time i'm feeling a little overwhelmed",
  ];
  const agent = [
    "A water heater replacement, got it. A plumber will call you back. Can I have your name?",
    "Thanks, Amardeep, A-M-A-R-D-E-E-P. What's the service address?",
  ];
  it("lets createCustomer through with the caller's number and no address", () => {
    expect(
      saveBlockedReason({
        callerTexts: caller,
        agentTexts: agent,
        address: undefined,
        phone: "+12065550123",
        name: { first: "Amardeep", last: "Singh" },
        priorAgentTexts: agent,
      }),
    ).toBeNull();
    expect(saveCannotSucceedYet(caller, agent)).toBeNull();
  });
  it("still needs the address from everyone else", () => {
    expect(saveCannotSucceedYet(caller.slice(0, 2), agent)).toBe("address_needed");
  });
});

describe("zipDisputedNote (2026-12-04, Amar's 3rd call)", () => {
  const zipReadback = "Thanks for that, David. Your ZIP code is 9-8-1-1-8, is that correct?";
  const numberReadback = "Is 2-oh-6-5-5-5-oh-1-6-8 the right number?";

  it("asks for the ZIP again when the caller says it is wrong while giving a number", () => {
    expect(
      zipDisputedNote(
        "so it's two zero six five five five zero one six eight but can you just take my zip code once again i think that's wrong",
        "Got it, David. Could you please confirm the best number to reach you?",
      ),
    ).toContain("correct ZIP code");
  });

  it("asks for the ZIP again on a bare no to a ZIP readback", () => {
    expect(zipDisputedNote("no it's not correct", zipReadback)).toContain("correct ZIP code");
    expect(zipDisputedNote("sorry, no it's not", zipReadback)).toContain("correct ZIP code");
  });

  it("asks for the ZIP when the caller says it was never taken", () => {
    expect(zipDisputedNote("but you forgot to take my zip code", numberReadback)).toContain("correct ZIP code");
  });

  it("leaves a no to the whole closing readback alone (QA client1130-04)", () => {
    expect(
      zipDisputedNote(
        "no that's not right",
        "Let me make sure I have it right: Dana, D-A-N-A, Whitfield, at 1-2-oh-oh Pine Street, ZIP 9-8-1-oh-1. Is that right?",
      ),
    ).toBeNull();
  });

  it("stays out of the way otherwise", () => {
    expect(zipDisputedNote("yeah that's correct", zipReadback)).toBeNull();
    expect(zipDisputedNote("no it's nine eight one two two", zipReadback)).toBeNull();
    expect(zipDisputedNote("no it's not", numberReadback)).toBeNull();
    expect(zipDisputedNote("no hot water at all", "What's going on today?")).toBeNull();
    expect(zipDisputedNote("my zip code is nine eight one one eight", "And the ZIP?")).toBeNull();
  });
});

describe("spokenNumberNotReadBack (2026-12-04, Amar's 1st and 3rd calls)", () => {
  const gave = ["no it's not", "it's two zero six five five five zero one six eight"];
  it("is true until Grace has said the number back", () => {
    expect(spokenNumberNotReadBack(gave, ["What's the best number to reach you?"])).toBe(true);
    expect(
      spokenNumberNotReadBack(gave, ["Is 2-oh-6-5-5-5-oh-1-6-8 the right number?"]),
    ).toBe(false);
  });
  it("is false when the caller gave no number", () => {
    expect(spokenNumberNotReadBack(["yeah that's correct"], ["Is that right?"])).toBe(false);
  });
});
