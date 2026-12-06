import { Module } from "@nestjs/common";
import { FormCallbackController } from "./form-callback.controller";
import { FormCallbackService } from "./form-callback.service";
import { FormSmsReplyController } from "./form-sms-reply.controller";
import { LeadSmsService } from "./lead-sms.service";

@Module({
  controllers: [FormCallbackController, FormSmsReplyController],
  providers: [FormCallbackService, LeadSmsService],
})
export class FormCallbackModule {}
