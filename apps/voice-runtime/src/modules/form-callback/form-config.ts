function numbers(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((number) => number.trim())
    .filter(Boolean);
}

/** Numbers that may always be called, at any hour. Their leads never reach the real team. */
export function isTestNumber(phone: string): boolean {
  return numbers("FORM_CALL_TEST_NUMBERS").includes(phone);
}

/** Who gets the lead text: the real team, or the tester's own phone for a test call. */
export function leadSmsRecipients(customerPhone: string): string[] {
  return numbers(isTestNumber(customerPhone) ? "FORM_TEST_TEAM_NUMBERS" : "FORM_TEAM_SMS_NUMBERS");
}

/** Who Grace rings when the customer wants a person, in the order to try them. Never the caller's own phone. */
export function transferNumbers(customerPhone: string): string[] {
  return isTestNumber(customerPhone)
    ? numbers("FORM_TEST_TEAM_NUMBERS")
    : numbers("FORM_TRANSFER_NUMBERS").filter((number) => number !== customerPhone);
}

/** Everyone who got the same lead texts as this person, themselves included. Empty for a stranger. */
export function teamOf(phone: string): string[] {
  return (
    [numbers("FORM_TEAM_SMS_NUMBERS"), numbers("FORM_TEST_TEAM_NUMBERS")].find((team) =>
      team.includes(phone),
    ) ?? []
  );
}
