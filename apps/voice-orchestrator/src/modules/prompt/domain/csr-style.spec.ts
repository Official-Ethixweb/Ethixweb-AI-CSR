import { BOOKING_ROLE, csrStyleFor, platformBasePrompt } from "./csr-style";
import { PLATFORM_BASE_PROMPT_V1, RECEPTIONIST_ROLE } from "./prompt-layers";
import { buildOpeningGreeting } from "../../conversation/application/start-conversation.use-case";

describe("csr style: receptionist or booking, switched in one place (2026-12-01)", () => {
  it("is receptionist unless set", () => {
    expect(csrStyleFor("b1", {})).toBe("receptionist");
    expect(csrStyleFor("b1", { CSR_STYLE: "something else" })).toBe("receptionist");
  });
  it("is booking for the whole line with CSR_STYLE=booking", () => {
    expect(csrStyleFor("b1", { CSR_STYLE: "Booking" })).toBe("booking");
  });
  it("lets one business differ", () => {
    const env = { CSR_STYLE: "receptionist", CSR_STYLE_BY_BUSINESS: '{"b2":"booking"}' };
    expect(csrStyleFor("b2", env)).toBe("booking");
    expect(csrStyleFor("b1", env)).toBe("receptionist");
  });
  it("ignores a malformed per-business map", () => {
    expect(csrStyleFor("b1", { CSR_STYLE: "booking", CSR_STYLE_BY_BUSINESS: "{oops" })).toBe("booking");
  });

  it("swaps only the role paragraph", () => {
    const booking = platformBasePrompt("booking");
    expect(platformBasePrompt("receptionist")).toBe(PLATFORM_BASE_PROMPT_V1);
    expect(booking).toContain(BOOKING_ROLE);
    expect(booking).not.toContain(RECEPTIONIST_ROLE);
    expect(booking.replace(BOOKING_ROLE, RECEPTIONIST_ROLE)).toBe(PLATFORM_BASE_PROMPT_V1);
    expect(booking.split(/\s+/).length).toBeLessThan(4000);
  });
  it("never lets the booking line promise a time", () => {
    expect(BOOKING_ROLE).toMatch(/never offer or promise a day or time/);
  });

  it("greets for the style", () => {
    expect(buildOpeningGreeting("All Phase Plumbing", "booking")).toBe(
      "Thanks for calling All Phase Plumbing, this is Grace. I'm here to get you booked in. What do you need done?",
    );
    expect(buildOpeningGreeting("All Phase Plumbing")).toBe(
      "Thanks for calling All Phase Plumbing, this is Grace at the front desk. How can I help?",
    );
  });
});
