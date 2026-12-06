import { Module } from "@nestjs/common";
import { CallRecordsService } from "./call-records.service";
import { FormCallbackController } from "./form-callback.controller";
import { FormCallbackService } from "./form-callback.service";
import { FormSmsReplyController } from "./form-sms-reply.controller";
import { InboundCallController } from "./inbound-call.controller";
import { LeadSmsService } from "./lead-sms.service";

@Module({
  controllers: [FormCallbackController, FormSmsReplyController, InboundCallController],
  providers: [FormCallbackService, LeadSmsService, CallRecordsService],
})
export class FormCallbackModule {}
