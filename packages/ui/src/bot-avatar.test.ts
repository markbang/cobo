import { expect, test } from "bun:test";
import { avatarArt } from "./bot-avatar";

function luminance(hex: string) {
  const rgb = Bun.color(hex, "[rgb]");
  if (!rgb) throw new Error(`Invalid avatar color: ${hex}`);
  const [r, g, b] = rgb.map((channel) => {
    const v = channel / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const { cream, charcoal, presets } = avatarArt;
for (const [preset, { eyes, enamel }] of Object.entries(presets)) {
  test(`${preset} eyes and pin meet 3:1 graphical contrast`, () => {
    expect((luminance(cream) + 0.05) / (luminance(eyes) + 0.05)).toBeGreaterThanOrEqual(3);
    expect((luminance(enamel) + 0.05) / (luminance(charcoal) + 0.05)).toBeGreaterThanOrEqual(3);
  });
}
