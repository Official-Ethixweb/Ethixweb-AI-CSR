import { z } from "zod";

/** Free text from a public web form ends up inside Grace's prompt: drop template braces, control characters and line breaks, and cap the length. */
const formText = (max: number) =>
  z
    .string()
    .optional()
    .transform((value) =>
      (value ?? "")
        // eslint-disable-next-line no-control-regex -- stripping them is the point
        .replace(/[\u0000-\u001f\u007f{}[\]<>]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max)
        .trim(),
    );

/** Automated calls need the person's consent (TCPA), so the form's consent box must really be ticked. */
const consent = z
  .union([z.boolean(), z.string()])
  .optional()
  .transform(
    (value) =>
      value === true || (typeof value === "string" && /^(true|yes|on|1)$/i.test(value.trim())),
  );

export const FormRequestSchema = z.object({
  name: formText(40),
  phone: z.string().min(1).max(40),
  zip: formText(10),
  service: formText(150),
  message: formText(400),
  consent,
});
export type FormRequest = z.infer<typeof FormRequestSchema>;

/**
 * Area codes that start with +1 but are not the US or Canada (Caribbean and
 * others), plus 900 premium lines. They are dialled like a US number, bill
 * like an international one, and are the classic toll-fraud target for any
 * form that triggers a phone call.
 */
const BLOCKED_AREA_CODES = new Set(
  "242 246 264 268 284 345 441 473 649 658 664 721 758 767 784 809 829 849 868 869 876 900 976".split(
    " ",
  ),
);

/** "(206) 555-0123" to "+12065550123". Numbers already written with a + keep their country code. Null when it is not a phone number. */
export function toE164(raw: string): string | null {
  const digits = raw.replace(/\D/g, "");
  if (raw.trim().startsWith("+") && !digits.startsWith("1")) {
    return /^[2-9]\d{7,14}$/.test(digits) ? `+${digits}` : null;
  }
  const national = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  return /^[2-9]\d{2}[2-9]\d{6}$/.test(national) ? `+1${national}` : null;
}

export function isCallableCustomerNumber(e164: string): boolean {
  return e164.startsWith("+1") && !BLOCKED_AREA_CODES.has(e164.slice(2, 5));
}

/** Automated calls are only allowed from 8 AM to 9 PM. */
export function isCallingHour(now: Date, timezone: string): boolean {
  const hour = Number(
    new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hourCycle: "h23",
      timeZone: timezone,
    }).format(now),
  );
  return hour >= 8 && hour < 21;
}
