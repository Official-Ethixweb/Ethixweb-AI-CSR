import { Body, Controller, Header, HttpCode, Inject, Post, UseGuards } from "@nestjs/common";
import type { StructuredLogger } from "@ethixweb/shared-kernel";
import { APP_LOGGER } from "../../shared/observability/app-logger.module";
import { TwilioSignatureGuard } from "../telephony/interfaces/guards/twilio-signature.guard";
import { teamOf } from "./form-config";
import {
  ALREADY_BOOKED_REPLY,
  bookedSms,
  HELP_REPLY,
  latestLead,
  NO_LEAD_REPLY,
  pleaseCallSms,
  readReply,
} from "./lead-sms";
import { LeadSmsService } from "./lead-sms.service";

/**
 * The team answering YES or NO to a lead text. One YES from anyone closes the
 * lead for everyone. Anyone else texting the number gets no reply, as before.
 */
@UseGuards(TwilioSignatureGuard)
@Controller("webhooks/twilio")
export class FormSmsReplyController {
  constructor(
    private readonly leadSms: LeadSmsService,
    @Inject(APP_LOGGER) private readonly logger: StructuredLogger,
  ) {}

  @Post("form-sms")
  @HttpCode(200)
  @Header("Content-Type", "text/xml")
  async reply(@Body() body: Record<string, string>): Promise<string> {
    const from = body["From"] ?? "";
    const team = teamOf(from);
    if (team.length === 0) {
      return twiml("");
    }
    const answer = readReply(body["Body"] ?? "");
    this.logger.info("form lead reply", { answer, numberEnding: from.slice(-4) });
    try {
      return twiml(await this.answer(answer, from, team));
    } catch (error) {
      this.logger.error("form lead lookup failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return twiml("Sorry, that did not work. Please send your reply again.");
    }
  }

  private async answer(
    answer: ReturnType<typeof readReply>,
    from: string,
    team: string[],
  ): Promise<string> {
    if (answer === "other") {
      return HELP_REPLY;
    }
    const lead = latestLead(await this.leadSms.textsSentTo(from));
    if (!lead) {
      return NO_LEAD_REPLY;
    }
    if (lead.booked) {
      return ALREADY_BOOKED_REPLY;
    }
    if (answer === "no") {
      return pleaseCallSms(lead.details);
    }
    const others = team.filter((number) => number !== from);
    await Promise.all(others.map((to) => this.leadSms.send(to, bookedSms(lead.details, false))));
    return bookedSms(lead.details, true);
  }
}

function twiml(message: string): string {
  const escaped = message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${escaped ? `<Message>${escaped}</Message>` : ""}</Response>`;
}
