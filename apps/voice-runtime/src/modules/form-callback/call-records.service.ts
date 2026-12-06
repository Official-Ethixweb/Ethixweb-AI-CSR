import { Inject, Injectable } from "@nestjs/common";
import type { StructuredLogger } from "@ethixweb/shared-kernel";
import { APP_LOGGER } from "../../shared/observability/app-logger.module";
import type { Lead } from "./lead-sms";
import type { VapiCall } from "./vapi-call";

const REQUEST_TIMEOUT_MS = 8_000;
/** The caller hears ringing while we look them up. */
const LOOKUP_TIMEOUT_MS = 1_500;

/** Puts Vapi's office-line calls and their leads in the dashboard, through the same core-api endpoints the old line uses. */
@Injectable()
export class CallRecordsService {
  constructor(@Inject(APP_LOGGER) private readonly logger: StructuredLogger) {}

  /** First name saved for this phone number, so Grace can greet a returning caller. Empty when unknown or slow. */
  async knownFirstName(phone: string): Promise<string> {
    if (!isConfigured() || !/^\+\d{8,15}$/.test(phone)) {
      return "";
    }
    try {
      const known = await this.post(
        "/internal/customers/resolve",
        { businessId: process.env["TENANT_ROUTING_DEFAULT_BUSINESS_ID"], phoneE164: phone },
        LOOKUP_TIMEOUT_MS,
      );
      const first = known?.name?.trim().split(/\s+/)[0] ?? "";
      const isName = /^\p{L}[\p{L}'-]{1,19}$/u.test(first);
      return isName &&
        !/^(name|unknown|caller|customer|not|no|none|test|mr|mrs|ms|dr)$/i.test(first)
        ? first
        : "";
    } catch (error) {
      this.logger.warn("returning caller lookup failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return "";
    }
  }

  /** Remembers a website customer Grace spoke to, for when they phone in later. Best effort. */
  async remember(lead: Lead): Promise<void> {
    if (!isConfigured() || !lead.name) {
      return;
    }
    try {
      await this.customerId(process.env["TENANT_ROUTING_DEFAULT_BUSINESS_ID"], lead);
    } catch (error) {
      this.logger.warn("website customer not remembered", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Best effort: the team already has the text, so a failure here is only logged. */
  async save(call: VapiCall, lead: Lead | null): Promise<void> {
    if (!isConfigured() || !call.id) {
      this.logger.warn("phone call not saved to the dashboard: core-api is not configured");
      return;
    }
    const businessId = process.env["TENANT_ROUTING_DEFAULT_BUSINESS_ID"];
    const endedAt = call.endedAt ?? new Date(Date.now()).toISOString();
    try {
      await this.post("/internal/calls", {
        businessId,
        direction: "inbound",
        fromNumber: call.customer?.number || "unknown",
        toNumber: process.env["FORM_SMS_FROM"] || "unknown",
        telephonyCallSid: call.id,
        startedAt: call.startedAt ?? endedAt,
      });
      if (lead?.phone.startsWith("+")) {
        const said = call.analysis?.structuredData ?? {};
        await this.post("/internal/leads", {
          businessId,
          customerId: await this.customerId(businessId, lead),
          callId: call.id,
          problemSummary: lead.problem || lead.outcome,
          priority: oneOf(said["priority"], ["emergency", "urgent", "estimate"], "routine"),
          leadType: oneOf(said["property"], ["commercial"], "residential"),
        });
      }
      await this.post(`/internal/calls/by-telephony-sid/${call.id}/end`, {
        status: lead ? "completed" : "abandoned",
        endReason: (call.endedReason || "unknown").slice(0, 100),
        endedAt,
        transcript: transcript(call),
      });
      this.logger.info("phone call saved to the dashboard", { vapiCallId: call.id, lead: !!lead });
    } catch (error) {
      this.logger.error("phone call not saved to the dashboard", {
        vapiCallId: call.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Saving a customer overwrites the stored name, so a caller who gave none keeps the one we have. */
  private async customerId(businessId: string | undefined, lead: Lead): Promise<string> {
    if (!lead.name) {
      const known = await this.post("/internal/customers/resolve", {
        businessId,
        phoneE164: lead.phone,
      });
      if (known?.id) {
        return known.id;
      }
    }
    const saved = await this.post("/internal/customers", {
      businessId,
      name: lead.name || "Name not given",
      phoneE164: lead.phone,
      ...(lead.address ? { address: { street: lead.address } } : {}),
    });
    if (!saved?.id) {
      throw new Error("core-api returned no customer id");
    }
    return saved.id;
  }

  private async post(
    path: string,
    body: unknown,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<{ id?: string; name?: string } | null> {
    const response = await fetch(`${process.env["CORE_API_BASE_URL"]}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Api-Key": process.env["CORE_API_SERVICE_API_KEY"] ?? "",
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify(body),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`core-api ${path} answered ${response.status}: ${text.slice(0, 200)}`);
    }
    return text ? (JSON.parse(text) as { id?: string; name?: string } | null) : null;
  }
}

function isConfigured(): boolean {
  return !!process.env["CORE_API_BASE_URL"] && !!process.env["CORE_API_SERVICE_API_KEY"];
}

function oneOf(value: unknown, allowed: string[], otherwise: string): string {
  return typeof value === "string" && allowed.includes(value) ? value : otherwise;
}

function transcript(call: VapiCall): Array<Record<string, unknown>> {
  const speakers: Record<string, string> = { user: "caller", bot: "agent", assistant: "agent" };
  return (call.artifact?.messages ?? [])
    .flatMap(({ role, message }) => {
      const speaker = speakers[role ?? ""];
      return speaker && message?.trim() ? [{ speaker, text: message.trim().slice(0, 8000) }] : [];
    })
    .slice(0, 2000)
    .map((turn, turnIndex) => ({ turnIndex, ...turn }));
}
