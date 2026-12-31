const source = await Bun.file(
  new URL("../packages/ui/src/tokens.stylex.ts", import.meta.url),
).text();
const palette = new Map<string, string[]>();
for (const [, name, light, dark] of source.matchAll(
  /"--([\w-]+)":\s*"light-dark\(#([\da-f]{6}),\s*#([\da-f]{6})\)"/gi,
)) {
  palette.set(name, [light, dark]);
}

function luminance(token: string, mode: number) {
  const hex = palette.get(token)?.[mode];
  if (!hex)
    throw new Error(`Missing ${token} in tokens.stylex.ts (expected light-dark with hex colors)`);
  const [r, g, b] = hex.match(/../g)!.map((pair) => {
    const value = Number.parseInt(pair, 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function check(text: string, surface: string) {
  for (const [index, mode] of ["light", "dark"].entries()) {
    const a = luminance(text, index);
    const b = luminance(surface, index);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5)
      throw new Error(`${mode} ${text} on ${surface}: ${ratio.toFixed(2)}:1 < 4.5:1`);
  }
}

for (const surface of ["paper", "surface", "soft", "tint"]) {
  for (const text of ["ink", "muted", "accent", "danger", "sage"]) check(text, surface);
}
check("ink", "line");
check("on-accent", "accent");
check("on-accent", "danger");
console.log("Cobo text contrast ≥ 4.5:1 in both themes");
