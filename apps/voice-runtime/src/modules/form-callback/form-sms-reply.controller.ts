import { Body, Controller, Header, HttpCode, Inject, Post, UseGuards } from "@nestjs/common";
import type { StructuredLogger } from "@ethixweb/shared-kernel";
import { APP_LOGGER } from "../../shared/observability/app-logger.module";
import { TwilioSignatureGuard } from "../telephony/interfaces/guards/twilio-signature.guard";
import { isTeamNumber } from "./form-config";
import { HELP_REPLY, readReply, YES_REPLY } from "./lead-sms";
import { LeadSmsService } from "./lead-sms.service";

/** The team answering YES or NO to a lead text. Anyone else texting the number gets no reply, as before. */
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
    if (!isTeamNumber(from)) {
      return twiml("");
    }
    const answer = readReply(body["Body"] ?? "");
    this.logger.info("form lead reply", { answer, numberEnding: from.slice(-4) });
    if (answer === "yes") {
      return twiml(YES_REPLY);
    }
    if (answer === "other") {
      return twiml(HELP_REPLY);
    }
    try {
      return twiml((await this.leadSms.latestLeadFor(from)) ?? "No open website lead found.");
    } catch (error) {
      this.logger.error("form lead lookup failed", {
        reason: error instanceof Error ? error.message : String(error),
      });
      return twiml("Please call them. Their details are in the lead text above.");
    }
  }
}

function twiml(message: string): string {
  const escaped = message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${escaped ? `<Message>${escaped}</Message>` : ""}</Response>`;
}
