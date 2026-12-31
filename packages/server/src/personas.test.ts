import { expect, test } from "bun:test";
import { defaultPersona } from "./personas";

for (const locale of ["zh-CN", "en"] as const) {
  const zh = locale === "zh-CN";
  test(`${locale} defaults expose only localized, editable profile copy`, () => {
    for (const slug of ["cos", "pm"] as const) {
      const profile = defaultPersona(slug, locale);
      expect(Object.keys(profile).sort()).toEqual([
        "antiJobs",
        "avatar",
        "instructions",
        "name",
        "role",
        "starters",
      ]);
      expect(profile.avatar).toBe(slug);
      expect(profile.role).not.toMatch(/[\r\n]/);
      expect(profile.role.length).toBeLessThanOrEqual(160);
      expect(profile.starters).toHaveLength(3);
      expect(new Set(profile.starters).size).toBe(3);
      for (const text of [
        profile.role,
        profile.instructions,
        profile.antiJobs,
        ...profile.starters,
      ]) {
        expect(text).toBe(text.trim());
        expect(text.length).toBeLessThanOrEqual(4000);
        expect(text).toMatch(zh ? /\p{Script=Han}/u : /^[^\p{Script=Han}]+$/u);
        expect(text).not.toMatch(/[/<>]|cohub|\b(?:space|session|turn|bot)Id\b|\.agents|\bCLI\b/i);
      }
      for (const starter of profile.starters) {
        expect(starter).not.toMatch(/[\r\n]/);
        expect(starter.length).toBeLessThanOrEqual(64);
      }
    }
  });

  test(`${locale} starters distinguish coordination from product delivery`, () => {
    const cos = defaultPersona("cos", locale);
    const pm = defaultPersona("pm", locale);
    expect(cos.name).toBe("CoS");
    expect(cos.role).toBe(zh ? "幕僚长" : "Chief of Staff");
    expect(cos.antiJobs).toContain(pm.name);
    expect(pm.name).toBe("PM");
    expect(pm.role).toBe(zh ? "产品与项目经理" : "Product & Project Manager");
    expect(pm.antiJobs).toContain(cos.name);
    for (const cue of zh ? ["拍板", "对比", "PM"] : ["decisions", "Compare", "PM"]) {
      expect(cos.starters.some((text) => text.includes(cue))).toBeTrue();
    }
    for (const cue of zh ? ["PRD", "范围", "每周"] : ["PRD", "Scope", "every Friday"]) {
      expect(pm.starters.some((text) => text.includes(cue))).toBeTrue();
    }
  });
}

test("editing one team's starters cannot change another team's defaults", () => {
  const first = defaultPersona("cos", "en");
  first.starters.length = 0;
  expect(defaultPersona("cos", "en").starters).toHaveLength(3);
});
