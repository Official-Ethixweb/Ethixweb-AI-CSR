import { Body, Controller, Header, HttpCode, Inject, Post, Query, UseGuards } from "@nestjs/common";
import type { StructuredLogger } from "@ethixweb/shared-kernel";
import { APP_LOGGER } from "../../shared/observability/app-logger.module";
import {
  buildNobodyAnsweredTwiml,
  buildPressToAcceptTwiml,
  buildRingTeamTwiml,
  EMPTY_TWIML,
} from "../telephony/domain/twiml.builder";
import { TwilioSignatureGuard } from "../telephony/interfaces/guards/twilio-signature.guard";
import { leadSmsRecipients, transferNumbers } from "./form-config";
import { missedTransferSms } from "./lead-sms";
import { LeadSmsService } from "./lead-sms.service";
import { ringTeamUrl } from "./pending-transfers";

/** Vapi picking up and dropping the call this fast means it failed (no credit, outage), not that anyone talked. */
const FAILED_CALL_SECONDS = 5;

/**
 * Twilio calls this when the office line's leg to Grace (Vapi) is over. If she
 * never really answered and the caller is still there, ring the team, so a Vapi outage never loses a caller.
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
  graceEnded(@Body() body: Record<string, string>): string {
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
    return this.ringNext(0, from);
  }

  /** Rings Larry, then Gary. Reached for every transfer, and when Grace cannot answer. */
  @Post("ring-team")
  @HttpCode(200)
  @Header("Content-Type", "text/xml")
  ringTeam(
    @Query("attempt") attempt: string,
    @Query("phone") phone: string,
    @Body() body: Record<string, string>,
  ): string {
    // "completed" alone is not enough: that is also a voicemail that never pressed 1.
    if (body["DialBridged"] === "true") {
      return EMPTY_TWIML;
    }
    // The customer gave up while it was ringing: nobody left to connect.
    const gaveUp = !!body["DialCallStatus"] && body["CallStatus"] !== "in-progress";
    return this.ringNext(gaveUp ? Infinity : Number(attempt) || 0, phone);
  }

  /** Played to the team member who picks up, before they get the customer. Voicemail cannot press 1. */
  @Post("team-answered")
  @HttpCode(200)
  @Header("Content-Type", "text/xml")
  teamAnswered(@Body() body: Record<string, string>): string {
    return body["Digits"] ? EMPTY_TWIML : buildPressToAcceptTwiml(`${baseUrl()}${ACCEPT_PATH}`);
  }

  private ringNext(attempt: number, customerPhone: string): string {
    const next = transferNumbers(customerPhone)[attempt];
    if (next) {
      return buildRingTeamTwiml({
        number: next,
        callerId: process.env["FORM_SMS_FROM"] ?? "",
        answeredUrl: `${baseUrl()}${ACCEPT_PATH}`,
        nextUrl: ringTeamUrl(attempt + 1, customerPhone),
      });
    }
    this.logger.warn("nobody on the team took the call", {
      numberEnding: customerPhone.slice(-4),
    });
    // Not awaited: the customer is on the line. send never throws.
    for (const to of leadSmsRecipients(customerPhone)) {
      void this.leadSms.send(to, missedTransferSms(customerPhone));
    }
    return buildNobodyAnsweredTwiml();
  }
}

const ACCEPT_PATH = "/webhooks/twilio/team-answered";

function baseUrl(): string {
  return (process.env["PUBLIC_BASE_URL"] ?? "").replace(/\/+$/, "");
}
