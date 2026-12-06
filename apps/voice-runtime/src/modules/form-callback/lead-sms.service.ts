import { Inject, Injectable } from "@nestjs/common";
import type { StructuredLogger } from "@ethixweb/shared-kernel";
import { APP_LOGGER } from "../../shared/observability/app-logger.module";
import { leadSmsRecipients } from "./form-config";
import { pleaseCallSms, renderLeadSms, type Lead } from "./lead-sms";

const REQUEST_TIMEOUT_MS = 8_000;
const DAY_MS = 24 * 60 * 60_000;
/** A spammed form must not flood the team's phones. */
const MAX_LEADS_PER_DAY = 50;

@Injectable()
export class LeadSmsService {
  private sentAt: number[] = [];

  constructor(@Inject(APP_LOGGER) private readonly logger: StructuredLogger) {}

  /** Texts every recipient. True when at least one text was accepted, or there is nobody to text. */
  async notifyTeam(lead: Lead): Promise<boolean> {
    const recipients = leadSmsRecipients(lead.phone);
    this.sentAt = this.sentAt.filter((at) => Date.now() - at < DAY_MS);
    if (recipients.length === 0 || this.sentAt.length >= MAX_LEADS_PER_DAY) {
      this.logger.warn("form lead text not sent", {
        reason: recipients.length === 0 ? "no recipients configured" : "daily limit",
      });
      return true;
    }
    this.sentAt.push(Date.now());
    const body = renderLeadSms(lead);
    const results = await Promise.all(recipients.map((to) => this.send(to, body)));
    const sent = results.filter(Boolean).length;
    this.logger.info("form lead texted", { sent, recipients: recipients.length });
    return sent > 0;
  }

  /** "Please call them" plus the client's details, for the last lead texted to this person. */
  async latestLeadFor(teamNumber: string): Promise<string | null> {
    const query = new URLSearchParams({
      To: teamNumber,
      From: process.env["FORM_SMS_FROM"] ?? "",
      PageSize: "50",
    });
    const response = await this.twilio(`?${query.toString()}`);
    if (!response.ok) {
      throw new Error(`Twilio answered ${response.status}`);
    }
    // Twilio lists the newest message first.
    const { messages } = (await response.json()) as { messages: Array<{ body: string }> };
    for (const message of messages) {
      const text = pleaseCallSms(message.body);
      if (text) {
        return text;
      }
    }
    return null;
  }

  private async send(to: string, body: string): Promise<boolean> {
    try {
      const response = await this.twilio("", {
        method: "POST",
        body: new URLSearchParams({ To: to, From: process.env["FORM_SMS_FROM"] ?? "", Body: body }),
      });
      if (response.ok) {
        return true;
      }
      this.logger.error("form lead text refused by Twilio", {
        httpStatus: response.status,
        numberEnding: to.slice(-4),
      });
    } catch (error) {
      this.logger.error("form lead text failed", {
        numberEnding: to.slice(-4),
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    return false;
  }

  private twilio(suffix: string, init: RequestInit = {}): Promise<Response> {
    const sid = process.env["TWILIO_ACCOUNT_SID"] ?? "";
    const auth = Buffer.from(`${sid}:${process.env["TWILIO_AUTH_TOKEN"] ?? ""}`).toString("base64");
    return fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json${suffix}`, {
      ...init,
      headers: { Authorization: `Basic ${auth}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  }
}
