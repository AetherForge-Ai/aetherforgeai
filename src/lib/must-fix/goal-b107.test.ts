// pull-check:v3-b107-2026-12-05
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { checkReleaseGate } from "@/lib/release-gate";
import { BUILD_RELEASE_ID } from "@/lib/goal-test-hooks";

/** b107: release marker. READY stays refused until a preview-b107 grade exists. */
const read = (p: string) => readFileSync(p, "utf8");
const VERSION = "v3-b107-2026-12-05";

function buildNumber(id: string): number {
  const m = /^v3-b(\d+)/.exec(id);
  if (!m) throw new Error(`not a build id: ${id}`);
  return Number(m[1]);
}

describe("b107", () => {
  it("pins the build id", () => {
    expect(read("public/build-version.txt").trim()).toBe(VERSION);
    expect(BUILD_RELEASE_ID).toBe(read("public/build-version.txt").trim());
    expect(read("qa/PULL-CHECK-2026-10-12.md")).toContain(`pull-check:${VERSION}`);
    expect(read("qa/PULL-CHECK-2026-10-12.md")).toContain("pull-check:v3-b106-2026-11-29");
    expect(read("qa/PULL-CHECK-2026-10-12.md")).toContain("DAILY-PRICES-GAP (#709)");
    expect(read("src/lib/daily-price-history.ts")).toContain("isCreditReceipt(row.symbol)");
    expect(read("src/app/markets/daily-prices/page.tsx")).toContain("Yahoo Finance is not used here.");
  });

  it("b107 is a newer build number than b106", () => {
    expect(buildNumber(VERSION)).toBeGreaterThan(buildNumber("v3-b106-2026-11-29"));
    expect(["b106", "b107"].sort()).toEqual(["b106", "b107"]);
    const newest = Math.max(
      ...readdirSync("src/lib/must-fix")
        .map((f) => /^goal-b(\d+)\.test\.ts$/.exec(f)?.[1])
        .filter((n): n is string => Boolean(n))
        .map(Number),
    );
    expect(newest).toBe(107);
    expect(newest).toBeGreaterThan(106);
    const version = read("public/build-version.txt").trim();
    const m = /^v3-(?:(?:goal|h1|g24|dedupe|g10|del404|fix|m7|cr6|g18|cr6b|dashclean|dashclean-d|dashclean-e)-)?b(\d+)[a-z]?-\d{4}-\d{2}-\d{2}$/.exec(version);
    expect(Number(m?.[1])).toBe(newest);
  });

  it("has no READY marker and no preview-b107 grade", () => {
    expect(existsSync("goal-loop/READY_TO_PUBLISH")).toBe(false);
    expect(readdirSync("goal-loop").some((n) => n === "preview-b107.md" || (n.startsWith("preview-b107-") && n.endsWith(".md")))).toBe(false);
    const r = checkReleaseGate({ read: (p) => (existsSync(p) ? read(p) : null), list: (d) => readdirSync(d) });
    expect(r).toEqual({ ok: true, ready: false });
  });

  it("dry run: marking this build READY is blocked until a preview-b107 grade exists", () => {
    const r = checkReleaseGate({ read: (p) => (p === "goal-loop/READY_TO_PUBLISH" ? `${VERSION}\n` : existsSync(p) ? read(p) : null), list: (d) => readdirSync(d) });
    expect(r).toEqual({ ok: false, reason: `No TT preview grade file goal-loop/preview-b107.md or preview-b107-*.md for ${VERSION}.` });
  });
});
