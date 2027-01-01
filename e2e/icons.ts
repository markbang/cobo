import { expect, type Page, type Request, type Response } from "@playwright/test";

const icons = [
  { rel: "icon", href: "/favicon.ico", type: "image/x-icon", sizes: "16x16 32x32 48x48" },
  { rel: "icon", href: "/favicon.svg", type: "image/svg+xml", sizes: "any" },
  { rel: "apple-touch-icon", href: "/apple-touch-icon.png", type: "", sizes: "180x180" },
];

export function isIconRequest(request: Request) {
  const url = new URL(request.url());
  return (
    request.method() === "GET" &&
    request.resourceType() === "image" &&
    icons.some(({ href }) => url.href === url.origin + href)
  );
}

function checkIco(bytes: Buffer) {
  expect([...bytes.subarray(0, 6)]).toEqual([0, 0, 1, 0, 3, 0]);
  const sizes = [];
  for (let i = 6; i < 54; i += 16) {
    const length = bytes.readUInt32LE(i + 8);
    const offset = bytes.readUInt32LE(i + 12);
    expect(length).toBeGreaterThan(0);
    expect(offset).toBeGreaterThanOrEqual(54);
    expect(offset + length).toBeLessThanOrEqual(bytes.length);
    sizes.push(`${bytes[i]}x${bytes[i + 1]}`);
  }
  expect(sizes.sort()).toEqual(["16x16", "32x32", "48x48"]);
}

export async function checkIcons(page: Page, response: Response) {
  const { origin } = new URL(page.url());
  const links = await page.evaluate(
    (html) => {
      function read(doc: Document) {
        return Array.from(
          doc.head.querySelectorAll<HTMLLinkElement>(
            'link[rel~="icon"], link[rel="apple-touch-icon"]',
          ),
          (link) => ({
            rel: link.rel,
            href: link.getAttribute("href"),
            type: link.type,
            sizes: link.sizes.value,
          }),
        );
      }
      return {
        initial: read(new DOMParser().parseFromString(html, "text/html")),
        live: read(document),
      };
    },
    await response.text(),
  );
  expect(links.initial).toEqual(icons);
  expect(links.live).toEqual(icons);

  for (const { href, type } of icons) {
    const url = origin + href;
    const asset = await page.request.get(url, { maxRedirects: 0 });
    expect(asset.status(), href).toBe(200);
    const headers = asset.headers();
    if (href === "/favicon.svg")
      expect(headers["content-type"]).toMatch(/^image\/svg\+xml(?:;\s*charset=utf-8)?$/i);
    else expect(headers["content-type"]).toBe(type || "image/png");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["cache-control"].split(/,\s*/).sort()).toEqual(["max-age=3600", "public"]);
    const bytes = await asset.body();
    if (href === "/favicon.ico") checkIco(bytes);
    else if (href === "/favicon.svg") expect(bytes.toString()).toMatch(/<svg\b/);
    else expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

    // Headless Chromium may skip favicon requests. Test the real document's img-src policy.
    const image = await page.evaluate(async (href) => {
      const img = new Image();
      img.src = href;
      await img.decode();
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.drawImage(img, 0, 0, 32, 32);
      const pixels = ctx.getImageData(0, 0, 32, 32).data;
      const colors = new Set<number>();
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3] > 128)
          colors.add((pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2]);
      }
      return {
        url: img.currentSrc,
        width: img.naturalWidth,
        height: img.naturalHeight,
        colors: colors.size,
      };
    }, href);
    expect(image.url).toBe(url);
    expect(image.colors, href).toBeGreaterThan(1);
    if (href === "/apple-touch-icon.png") expect(image).toMatchObject({ width: 180, height: 180 });
  }
  const violations = (await page.consoleMessages())
    .map((message) => message.text())
    .filter(
      (text) =>
        /content security policy/i.test(text) && icons.some(({ href }) => text.includes(href)),
    );
  expect(violations).toEqual([]);
}
