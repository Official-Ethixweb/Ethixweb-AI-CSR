import { Body, Controller, Header, HttpCode, Inject, Post, UseGuards } from "@nestjs/common";
import type { StructuredLogger } from "@ethixweb/shared-kernel";
import { APP_LOGGER } from "../../shared/observability/app-logger.module";
import { buildDialTeamTwiml, EMPTY_TWIML } from "../telephony/domain/twiml.builder";
import { TwilioSignatureGuard } from "../telephony/interfaces/guards/twilio-signature.guard";
import { transferNumbers } from "./form-config";
import { LeadSmsService } from "./lead-sms.service";

/** Vapi picking up and dropping the call this fast means it failed (no credit, outage), not that anyone talked. */
const FAILED_CALL_SECONDS = 5;

/**
 * Twilio calls this when the office line's leg to Grace (Vapi) is over. If she
 * never really answered and the caller is still there, ring the team and text
 * them the number, so a Vapi outage never loses a caller.
 */
@UseGuards(TwilioSignatureGuard)
@Controller("webhooks/twilio")
export class InboundCallController {
  constructor(
    private readonly leadSms: LeadSmsService,
    @Inject(APP_LOGGER) private readonly logger: StructuredLogger,
  ) {}

  @Post("grace-ended")
  @HttpCode(200)
  @Header("Content-Type", "text/xml")
  async graceEnded(@Body() body: Record<string, string>): Promise<string> {
    const talked =
      body["DialCallStatus"] === "completed" &&
      Number(body["DialCallDuration"] ?? 0) >= FAILED_CALL_SECONDS;
    if (talked || body["CallStatus"] !== "in-progress") {
      return EMPTY_TWIML;
    }
    const from = body["From"] ?? "";
    this.logger.error("Grace did not answer the office line, ringing the team", {
      dialStatus: body["DialCallStatus"],
      numberEnding: from.slice(-4),
    });
    // Not awaited: the caller is waiting on the line. notifyTeam never throws.
    void this.leadSms.notifyTeam({
      name: "",
      phone: from || "number hidden",
      problem: "Called the office line.",
      address: "",
      outcome: "Grace could not answer, the call went to Larry and Gary.",
      phonedIn: true,
    });
    return buildDialTeamTwiml(transferNumbers(from));
  }
}
