import { createHash, timingSafeEqual } from "node:crypto";
import { Body, Controller, Headers, HttpCode, HttpException, Post } from "@nestjs/common";
import { CallRecordsService } from "./call-records.service";
import { FormCallbackService, type FormCallbackStatus } from "./form-callback.service";
import { FormRequestSchema } from "./form-request";
import { expectTransfer } from "./pending-transfers";
import { buildInboundAnswer, transferAnswer } from "./vapi-call";

/** Called by the website's server and by Vapi, never by a visitor's browser: the token must stay secret. */
@Controller("forms")
export class FormCallbackController {
  constructor(
    private readonly service: FormCallbackService,
    private readonly callRecords: CallRecordsService,
  ) {}

  @Post("callback")
  @HttpCode(200)
  async submit(
    @Headers("x-form-token") token: string | undefined,
    @Body() body: unknown,
  ): Promise<{ status: FormCallbackStatus }> {
    requireToken(token);
    const form = FormRequestSchema.safeParse(body);
    if (!form.success) {
      const fields = form.error.issues.map((issue) => issue.path.join(".") || "body").join(", ");
      throw new HttpException(`invalid form fields: ${fields}`, 400);
    }
    return { status: await this.service.requestCall(form.data) };
  }

  /** Vapi asks who should take an incoming call. It waits 7.5 seconds at most, so the name lookup is capped well below that. */
  @Post("incoming-call")
  @HttpCode(200)
  async incomingCall(
    @Headers("x-form-token") token: string | undefined,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    requireToken(token);
    const message = (body as VapiMessage | null)?.message;
    if (message?.type !== "assistant-request") {
      return {};
    }
    return buildInboundAnswer(await this.callRecords.knownFirstName(callerOf(message)));
  }

  /** Vapi reports a finished call, or asks where to transfer a live one. */
  @Post("call-event")
  @HttpCode(200)
  async callEvent(
    @Headers("x-form-token") token: string | undefined,
    @Body() body: unknown,
  ): Promise<Record<string, unknown>> {
    requireToken(token);
    const message = (body as VapiMessage | null)?.message;
    if (message?.type === "transfer-destination-request") {
      expectTransfer(callerOf(message));
      return transferAnswer();
    }
    if (message?.type === "end-of-call-report" && typeof message.call?.id === "string") {
      await this.service.callEnded(message.call.id);
    }
    return { ok: true };
  }
}

interface VapiMessage {
  message?: {
    type?: unknown;
    customer?: { number?: string };
    call?: { id?: unknown; customer?: { number?: string } };
  };
}

function callerOf(message: NonNullable<VapiMessage["message"]>): string {
  return message.call?.customer?.number ?? message.customer?.number ?? "";
}

function requireToken(token: string | undefined): void {
  const expected = process.env["FORM_CALL_TOKEN"];
  const hash = (value: string): Buffer => createHash("sha256").update(value).digest();
  if (!expected || !token || !timingSafeEqual(hash(token), hash(expected))) {
    throw new HttpException("invalid form token", 401);
  }
}
