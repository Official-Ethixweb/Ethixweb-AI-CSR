/**
 * 2026-12-01 live call, an older caller: "i'm very confused in the service
 * address itself, that's why my son will call you after some time, will it
 * be fine". Grace said it was fine and asked for the address again, three
 * times. A caller who will call back (or have someone call) is not asked
 * for the address again.
 */
const CALLS_BACK_LATER =
  /\b(?:call (?:you |back )?(?:back )?(?:after|later|in a (?:bit|while)|tomorrow|another time)|call you after|(?:son|daughter|husband|wife|kid|grandson|granddaughter|brother|sister|someone|somebody|he|she) (?:will|can|could|is going to|should) (?:just )?(?:give you a )?call\b|(?:son|daughter|husband|wife|grandson|granddaughter) knows (?:it )?better|(?:don'?t|do not|can'?t|cannot) remember (?:the |my )?(?:address|street)|confused (?:about|with|in) (?:the |my )?(?:service )?address)/i;

/**
 * 2026-12-01 test call: "can i just call you like after some time" was
 * missed for the "like" in the middle. Fillers are taken out first.
 */
export function callsBackLater(text: string): boolean {
  const plain = text
    .toLowerCase()
    .replace(/\b(?:like|just|um+|uh+|maybe|probably|actually|kind of|sort of|you know|basically|i mean)\b/g, " ")
    .replace(/\s+/g, " ");
  return CALLS_BACK_LATER.test(plain);
}
