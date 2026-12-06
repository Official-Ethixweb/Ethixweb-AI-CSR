import { HttpException, Inject, Injectable } from "@nestjs/common";
import type { StructuredLogger } from "@ethixweb/shared-kernel";
import { APP_LOGGER } from "../../shared/observability/app-logger.module";
import { CallRecordsService } from "./call-records.service";
import { isTestNumber } from "./form-config";
import { isCallableCustomerNumber, isCallingHour, toE164, type FormRequest } from "./form-request";
import { LeadSmsService } from "./lead-sms.service";
import {
  buildCallRequest,
  customerSpoke,
  formProblem,
  leadFromCall,
  leadFromPhoneCall,
  type VapiCall,
} from "./vapi-call";

const VAPI_CALL_URL = "https://api.vapi.ai/call";
const REQUEST_TIMEOUT_MS = 8_000;
/** A double-clicked or retried form must not ring the same person twice. */
const REPEAT_WINDOW_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const DEFAULT_DAILY_LIMIT = 20;

export type FormCallbackStatus =
  | "calling"
  | "no_consent"
  | "number_not_allowed"
  | "outside_calling_hours"
  | "already_called"
  | "daily_limit_reached"
  | "call_failed";

/** When Grace does not call, the team still gets the lead, with the reason. The other statuses are silent: a duplicate, or a number this may not touch. */
const TEXT_TEAM_WITHOUT_CALL: Partial<Record<FormCallbackStatus, string>> = {
  outside_calling_hours: "Grace has not called them (night time).",
  daily_limit_reached: "Grace has not called them.",
  call_failed: "Grace could not call them.",
};

/**
 * Website form submitted: Grace (on Vapi) phones the person, then the team
 * gets a lead text they answer with YES or NO. Separate from the live phone
 * line on purpose: nothing in the Twilio call path uses this module.
 *
 * Safe by default: until FORM_CALL_LIVE=true only FORM_CALL_TEST_NUMBERS are
 * dialled, and those never text or ring the real team.
 *
 * The repeat and daily limits live in memory. There is one voice-runtime
 * process, and a restart only forgets the last few calls.
 */
@Injectable()
export class FormCallbackService {
  private placedCalls: Array<{ phone: string; at: number }> = [];
  private readonly reportedCalls = new Set<string>();

  constructor(
    private readonly leadSms: LeadSmsService,
    private readonly callRecords: CallRecordsService,
    @Inject(APP_LOGGER) private readonly logger: StructuredLogger,
  ) {}

  async requestCall(form: FormRequest): Promise<FormCallbackStatus> {
    const phone = toE164(form.phone);
    if (!phone) {
      throw new HttpException("phone is not a valid phone number", 400);
    }
    const config = vapiConfig();
    const status = this.refusal(form, phone) ?? (await this.placeCall(form, phone, config));
    this.logger.info("form callback", { status, numberEnding: phone.slice(-4) });

    const outcome = TEXT_TEAM_WITHOUT_CALL[status];
    if (outcome) {
      await this.leadSms.notifyTeam({
        name: form.name,
        phone,
        problem: formProblem(form),
        address: form.zip ? `ZIP ${form.zip}` : "",
        outcome,
      });
    }
    return status;
  }

  /** Vapi's end-of-call report. The call is read back from Vapi, because the copy in the report can be incomplete. */
  async callEnded(callId: string): Promise<void> {
    if (this.reportedCalls.has(callId)) {
      return;
    }
    this.reportedCalls.add(callId);
    try {
      const { apiKey, assistantId } = vapiConfig();
      const response = await fetch(`${VAPI_CALL_URL}/${encodeURIComponent(callId)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(`Vapi answered ${response.status}`);
      }
      const call = (await response.json()) as VapiCall;
      const phone = call.customer?.number;
      if (call.assistantId && call.assistantId === process.env["VAPI_INBOUND_ASSISTANT_ID"]) {
        const lead = leadFromPhoneCall(call);
        if (lead && !(await this.leadSms.notifyTeam(lead, phone))) {
          throw new Error("no lead text was accepted");
        }
        await this.callRecords.save(call, lead);
        return;
      }
      if (call.assistantId !== assistantId || !phone) {
        this.logger.warn("ended call is not a form callback", { vapiCallId: callId });
        return;
      }
      const lead = leadFromCall(call, phone);
      if (!(await this.leadSms.notifyTeam(lead))) {
        throw new Error("no lead text was accepted");
      }
      if (customerSpoke(call)) {
        await this.callRecords.remember(lead);
      }
    } catch (error) {
      // Forget it again so Vapi's retry gets another go at texting the lead.
      this.reportedCalls.delete(callId);
      this.logger.error("form call report failed", {
        vapiCallId: callId,
        reason: error instanceof Error ? error.message : String(error),
      });
      throw new HttpException("could not process the call report", 502);
    }
  }

  private async placeCall(
    form: FormRequest,
    phone: string,
    { apiKey, ...ids }: VapiConfig,
  ): Promise<"calling" | "call_failed"> {
    // Recorded before the request, so two submissions arriving together
    // cannot both pass the repeat check. Kept even when it fails: after a
    // timeout Vapi may already be dialling, and the team has the lead anyway.
    this.placedCalls.push({ phone, at: Date.now() });
    try {
      const response = await fetch(VAPI_CALL_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify(buildCallRequest(form, phone, ids)),
      });
      if (response.ok) {
        return "calling";
      }
      this.logger.error("form callback: Vapi refused the call", {
        httpStatus: response.status,
        reason: (await response.text().catch(() => "")).slice(0, 300),
      });
    } catch (error) {
      this.logger.error("form callback: Vapi unreachable", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    return "call_failed";
  }

  private refusal(form: FormRequest, phone: string): FormCallbackStatus | null {
    const now = Date.now();
    if (!form.consent) {
      return "no_consent";
    }
    const isTest = isTestNumber(phone);
    if (!isTest && (process.env["FORM_CALL_LIVE"] !== "true" || !isCallableCustomerNumber(phone))) {
      return "number_not_allowed";
    }
    this.placedCalls = this.placedCalls.filter((call) => now - call.at < DAY_MS);
    if (this.placedCalls.some((call) => call.phone === phone && now - call.at < REPEAT_WINDOW_MS)) {
      return "already_called";
    }
    const timezone = process.env["TENANT_ROUTING_DEFAULT_TIMEZONE"] || "America/Los_Angeles";
    if (!isTest && !isCallingHour(new Date(now), timezone)) {
      return "outside_calling_hours";
    }
    const limit = Number(process.env["FORM_CALL_DAILY_LIMIT"]) || DEFAULT_DAILY_LIMIT;
    return this.placedCalls.length >= limit ? "daily_limit_reached" : null;
  }
}

interface VapiConfig {
  apiKey: string;
  assistantId: string;
  phoneNumberId: string;
}

function vapiConfig(): VapiConfig {
  const apiKey = process.env["VAPI_API_KEY"];
  const assistantId = process.env["VAPI_FORM_ASSISTANT_ID"];
  const phoneNumberId = process.env["VAPI_PHONE_NUMBER_ID"];
  if (!apiKey || !assistantId || !phoneNumberId) {
    throw new HttpException("form callback is not configured", 503);
  }
  return { apiKey, assistantId, phoneNumberId };
}
