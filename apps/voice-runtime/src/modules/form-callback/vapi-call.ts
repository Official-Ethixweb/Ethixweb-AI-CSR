import { transferNumbers } from "./form-config";
import type { FormRequest } from "./form-request";
import type { Lead } from "./lead-sms";

/** The parts of Vapi's call object this module reads (GET /call/:id). */
export interface VapiCall {
  id?: string;
  assistantId?: string;
  endedReason?: string;
  customer?: { number?: string };
  artifact?: { transcript?: string };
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

export function buildCallRequest(
  form: FormRequest,
  phone: string,
  ids: { assistantId: string; phoneNumberId: string },
): Record<string, unknown> {
  const firstName = form.name.split(" ")[0];
  const transferTool = buildTransferTool(transferNumbers(phone));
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
      serverMessages: ["end-of-call-report"],
      server: {
        url: `${(process.env["PUBLIC_BASE_URL"] ?? "").replace(/\/+$/, "")}/forms/call-ended`,
        headers: { "x-form-token": process.env["FORM_CALL_TOKEN"] ?? "" },
        timeoutSeconds: 20,
        backoffPlan: { type: "fixed", maxRetries: 3, baseDelaySeconds: 10 },
      },
    },
  };
}

/** Warm transfer: if nobody picks up, or it is voicemail, the customer comes back to Grace instead of being cut off. */
function buildTransferTool(numbers: string[]): Record<string, unknown> | null {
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
        message:
          "Hi, this is Grace. I have a website customer on the line who wants to talk to someone. Connecting you now.",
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

function customerSpoke(call: VapiCall): boolean {
  return call.endedReason !== "voicemail" && /^User:/m.test(call.artifact?.transcript ?? "");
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
