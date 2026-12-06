import { createHash, timingSafeEqual } from "node:crypto";
import { Body, Controller, Headers, HttpCode, HttpException, Post } from "@nestjs/common";
import { FormCallbackService, type FormCallbackStatus } from "./form-callback.service";
import { FormRequestSchema } from "./form-request";

/** Called by the website's server and by Vapi, never by a visitor's browser: the token must stay secret. */
@Controller("forms")
export class FormCallbackController {
  constructor(private readonly service: FormCallbackService) {}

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

  @Post("call-ended")
  @HttpCode(200)
  async callEnded(
    @Headers("x-form-token") token: string | undefined,
    @Body() body: unknown,
  ): Promise<{ ok: true }> {
    requireToken(token);
    const message = (body as { message?: { type?: unknown; call?: { id?: unknown } } } | null)
      ?.message;
    if (message?.type === "end-of-call-report" && typeof message.call?.id === "string") {
      await this.service.callEnded(message.call.id);
    }
    return { ok: true };
  }
}

function requireToken(token: string | undefined): void {
  const expected = process.env["FORM_CALL_TOKEN"];
  const hash = (value: string): Buffer => createHash("sha256").update(value).digest();
  if (!expected || !token || !timingSafeEqual(hash(token), hash(expected))) {
    throw new HttpException("invalid form token", 401);
  }
}
