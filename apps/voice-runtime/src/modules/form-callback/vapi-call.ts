import { transferNumbers } from "./form-config";
import { toE164, type FormRequest } from "./form-request";
import type { Lead } from "./lead-sms";

/** The parts of Vapi's call object this module reads (GET /call/:id). */
export interface VapiCall {
  id?: string;
  assistantId?: string;
  endedReason?: string;
  customer?: { number?: string };
  startedAt?: string;
  endedAt?: string;
  artifact?: { transcript?: string; messages?: Array<{ role?: string; message?: string }> };
  analysis?: { structuredData?: Record<string, unknown> };
  assistantOverrides?: { variableValues?: Record<string, unknown> };
}

/**
 * Grace decides what is voicemail, not Vapi's automatic detection: on the
 * first real test call (2026-12-06) that took a phone's call screening
 * ("Thanks. Please stay on the line.") for voicemail and hung up on a person
 * about to answer. The rejection rule makes that impossible even if the model
 * gets it wrong.
 */
const VOICEMAIL_TOOL = {
  type: "voicemail",
  beepDetectionEnabled: true,
  rejectionPlan: {
    conditions: [
      {
        type: "regex",
        regex:
          "(?i)(stay on the line|hold the line|please hold|one moment|record your name|say your name|state your name|who is calling|who's calling|reason for (your call|calling)|why you('re| are) calling|(person|they|he|she) (is|are|'s|'re) available)",
        target: { position: -1, role: "user" },
      },
    ],
  },
};

/** What Vapi pulls out of the conversation for the lead text. */
const LEAD_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", description: "The customer's full name as confirmed on the call." },
    problem: {
      type: "string",
      description:
        "The plumbing problem and anything the plumber must know, including urgency and preferred time. One plain sentence, at most 25 words, in English. If they asked not to be called, or said they never sent a request, start with exactly that, e.g. 'DO NOT CALL: says they never sent a request.'",
    },
    address: {
      type: "string",
      description:
        "Service address including ZIP, only what the customer said. Empty if not given.",
    },
  },
};

/** A call to the office line also decides whether there is anything to follow up, and how the dashboard files it. */
const PHONE_LEAD_SCHEMA = {
  type: "object",
  properties: {
    ...LEAD_SCHEMA.properties,
    phone: {
      type: "string",
      description:
        "Callback number the caller gave, digits only. Empty if they gave none or it is the number they called from.",
    },
    follow_up: {
      type: "boolean",
      description:
        "False only for spam, sales calls, robocalls, wrong numbers, or a caller who clearly wants nothing more from the team. True for everyone else, including unfinished requests and complaints.",
    },
    priority: {
      type: "string",
      enum: ["emergency", "urgent", "routine", "estimate"],
      description:
        "emergency: active flooding, sewage, gas or danger. urgent: needs help today. estimate: wants a look and a quote. Otherwise routine.",
    },
    property: { type: "string", enum: ["residential", "commercial"] },
  },
};

const reportToUs = () => ({
  serverMessages: ["end-of-call-report"],
  server: {
    url: `${(process.env["PUBLIC_BASE_URL"] ?? "").replace(/\/+$/, "")}/forms/call-ended`,
    headers: { "x-form-token": process.env["FORM_CALL_TOKEN"] ?? "" },
    timeoutSeconds: 20,
    backoffPlan: { type: "fixed", maxRetries: 3, baseDelaySeconds: 10 },
  },
});

/** Our answer when Vapi asks who should take an incoming call. */
export function buildInboundAnswer(
  callerPhone: string,
  knownName: string,
): Record<string, unknown> {
  const transferTool = buildTransferTool(transferNumbers(callerPhone), "customer");
  return {
    assistantId: process.env["VAPI_INBOUND_ASSISTANT_ID"],
    assistantOverrides: {
      ...(knownName
        ? {
            firstMessage: `Thanks for calling All Phase Plumbing, this is Grace. Is this ${knownName}? So nice to talk to you again!`,
          }
        : {}),
      variableValues: { known_name: knownName || "none" },
      ...(transferTool ? { "tools:append": [transferTool] } : {}),
      analysisPlan: { structuredDataPlan: { enabled: true, schema: PHONE_LEAD_SCHEMA } },
      ...reportToUs(),
    },
  };
}

export function buildCallRequest(
  form: FormRequest,
  phone: string,
  ids: { assistantId: string; phoneNumberId: string },
): Record<string, unknown> {
  const firstName = form.name.split(" ")[0];
  const transferTool = buildTransferTool(transferNumbers(phone), "website customer");
  return {
    ...ids,
    customer: { number: phone, ...(form.name ? { name: form.name } : {}) },
    assistantOverrides: {
      firstMessage: `Hi${firstName ? ` ${firstName}` : ""}, this is Grace from All Phase Plumbing. You just sent us a request on our website. Is now a good time?`,
      voicemailDetection: "off",
      voicemailMessage:
        "Hi, this is Grace from All Phase Plumbing, calling about the request you sent on our website. Please call us back at 2 0 6, 3 0 9, 1 0 8 8. Thank you!",
      variableValues: {
        form_name: form.name || "not given",
        form_zip: form.zip || "not given",
        form_problem: formProblem(form) || "not given",
      },
      "tools:append": [VOICEMAIL_TOOL, ...(transferTool ? [transferTool] : [])],
      analysisPlan: { structuredDataPlan: { enabled: true, schema: LEAD_SCHEMA } },
      ...reportToUs(),
    },
  };
}

/** Warm transfer: if nobody picks up, or it is voicemail, the customer comes back to Grace instead of being cut off. */
function buildTransferTool(numbers: string[], who: string): Record<string, unknown> | null {
  if (numbers.length === 0) {
    return null;
  }
  return {
    type: "transferCall",
    destinations: numbers.map((number, index) => ({
      type: "number",
      number,
      description:
        index === 0
          ? "A team member. Always try this one first."
          : `Backup team member ${index}. Use only after the one before did not answer.`,
      message: index === 0 ? "Sure, connecting you now." : "Let me try someone else.",
      transferPlan: {
        mode: "warm-transfer-experimental",
        message: `Hi, this is Grace. I have a ${who} on the line who wants to talk to someone. Connecting you now.`,
        fallbackPlan: { message: "Sorry, they didn't pick up.", endCallEnabled: false },
      },
    })),
  };
}

/** What the customer typed: the service they picked plus any message. */
export function formProblem(form: Pick<FormRequest, "service" | "message">): string {
  return [form.service, form.message].filter(Boolean).join(". ");
}

/** The finished call as a lead. What was said on the call wins over what was typed in the form. */
export function leadFromCall(call: VapiCall, phone: string): Lead {
  const said = call.analysis?.structuredData ?? {};
  const typed = call.assistantOverrides?.variableValues ?? {};
  const spoke = customerSpoke(call);
  const pick = (spoken: string, form: string, max: number): string =>
    (spoke && clean(said[spoken], max)) || clean(typed[form], max);
  const zip = clean(typed["form_zip"], 10);
  return {
    name: pick("name", "form_name", 60),
    phone,
    problem: pick("problem", "form_problem", 250),
    address: (spoke && clean(said["address"], 150)) || (zip ? `ZIP ${zip}` : ""),
    outcome: outcome(call, spoke),
  };
}

export function customerSpoke(call: VapiCall): boolean {
  return call.endedReason !== "voicemail" && /^User:/m.test(call.artifact?.transcript ?? "");
}

/** A finished call to the office line. Null when there is nobody to call back: a hang-up, spam, a wrong number. */
export function leadFromPhoneCall(call: VapiCall): Lead | null {
  const said = call.analysis?.structuredData ?? {};
  const transferred = call.endedReason === "assistant-forwarded-call";
  if (!transferred && (!customerSpoke(call) || said["follow_up"] === false)) {
    return null;
  }
  return {
    name: clean(said["name"], 60),
    phone: toE164(clean(said["phone"], 40)) ?? call.customer?.number ?? "number hidden",
    problem: clean(said["problem"], 250),
    address: clean(said["address"], 150),
    outcome: outcome(call, true),
    phonedIn: true,
  };
}

function outcome(call: VapiCall, spoke: boolean): string {
  if (call.endedReason === "assistant-forwarded-call") {
    return "Grace transferred them to the team.";
  }
  if (spoke) {
    return "Grace spoke to them.";
  }
  return call.endedReason === "voicemail"
    ? "Grace called and left a voicemail."
    : "Grace called, could not reach them.";
}

function clean(value: unknown, max: number): string {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return /^(not given|unknown|n\/a|none|null)$/i.test(text) ? "" : text.slice(0, max).trim();
}
