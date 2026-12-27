import { describe, expect, it } from "vitest";
import { costUsd, isPriced, rateFor } from "./prices.js";

const MILLION = 1_000_000;
const tokens = (values: Partial<Parameters<typeof costUsd>[3]> = {}) => ({
  input: 0,
  cacheRead: 0,
  cacheWriteShort: 0,
  cacheWriteLong: 0,
  output: 0,
  ...values,
});

describe("prices", () => {
  it("prices every token class on its own", () => {
    const each = tokens({
      input: MILLION,
      cacheRead: MILLION,
      cacheWriteShort: MILLION,
      cacheWriteLong: MILLION,
      output: MILLION,
    });
    expect(costUsd("claude", "claude-opus-5-6", "standard", each)).toBeCloseTo(
      4 + 0.2 + 5 + 8 + 20,
    );
    expect(costUsd("claude", "claude-opus-5-5", "fast", each)).toBeCloseTo(
      2 * 37.2,
    );
  });

  it("charges a long prompt at the long rate, counting cached tokens", () => {
    const long = tokens({ input: 1, cacheRead: 272_000, output: MILLION });
    expect(rateFor("codex", "gpt-6.2-sol", false, long)).toBe("long");
    expect(
      rateFor("codex", "gpt-6.2-sol", true, tokens({ cacheRead: 272_000 })),
    ).toBe("fast");
    expect(costUsd("codex", "gpt-6.2-sol", "long", long)).toBeCloseTo(
      2 * ((2 + 272_000 * 0.1) / MILLION) + 15,
    );
    expect(
      costUsd(
        "claude",
        "claude-haiku-5-5",
        "long",
        tokens({ input: MILLION, output: MILLION }),
      ),
    ).toBeCloseTo(0.5 + 2.5);
  });

  it("finds the price of a dated snapshot", () => {
    expect(isPriced("claude", "claude-haiku-4-5-20251001")).toBe(true);
    expect(isPriced("codex", "gpt-5.2-2025-12-11")).toBe(true);
  });

  it("charges an unknown model the provider's highest price, never zero", () => {
    expect(isPriced("codex", "gpt-reserve")).toBe(false);
    expect(isPriced("codex", "constructor")).toBe(false);
    expect(
      costUsd("codex", "gpt-reserve", "standard", tokens({ output: MILLION })),
    ).toBe(50);
  });
});
