import type { PoolProvider } from "../contracts.js";

/**
 * API list prices in USD per million tokens. This file is the only place that
 * holds a price. Spend is stored as tokens and priced when it is read, so an
 * edit here also re-prices the weeks already recorded.
 *
 * Checked 2026-12-26 against
 * https://platform.claude.com/docs/en/about-claude/pricing and
 * https://developers.openai.com/api/docs/pricing
 *
 * Subscription accounts are not billed per token. For them the result is what
 * the same tokens would cost on the API.
 */
interface PriceCard {
  input: number;
  cacheRead: number;
  /** Claude's 5-minute cache write, OpenAI's 30-minute one. */
  cacheWriteShort: number;
  /** Claude's 1-hour cache write, OpenAI's 12-hour one. */
  cacheWriteLong: number;
  output: number;
}

interface ModelPrice extends PriceCard {
  /** Multiplies every class when the response ran in fast or priority mode. */
  fast: number;
  /** Applies to the whole request once its prompt is longer than `above`. */
  long: { above: number; input: number; output: number } | null;
}

export const RATES = ["standard", "long", "fast", "fast-long"] as const;
export type Rate = (typeof RATES)[number];

export interface TokenCounts {
  input: number;
  cacheRead: number;
  cacheWriteShort: number;
  cacheWriteLong: number;
  output: number;
}

function price(
  input: number,
  cacheRead: number,
  cacheWriteShort: number,
  cacheWriteLong: number,
  output: number,
  options: Partial<Pick<ModelPrice, "fast" | "long">> = {},
): ModelPrice {
  return {
    input,
    cacheRead,
    cacheWriteShort,
    cacheWriteLong,
    output,
    fast: 2,
    long: null,
    ...options,
  };
}

const OPENAI_LONG = { long: { above: 272_000, input: 2, output: 1.5 } };

const PRICES: Record<PoolProvider, Readonly<Record<string, ModelPrice>>> = {
  claude: {
    "claude-fable-5-2": price(8, 0.2, 10, 16, 40),
    "claude-mythos-5-2": price(8, 0.2, 10, 16, 40),
    "claude-fable-5-1": price(10, 0.25, 12.5, 20, 50),
    "claude-mythos-5-1": price(10, 0.25, 12.5, 20, 50),
    "claude-fable-5": price(10, 1, 12.5, 20, 50),
    "claude-mythos-5": price(10, 1, 12.5, 20, 50),
    "claude-opus-5-6": price(4, 0.2, 5, 8, 20),
    "claude-opus-5-5": price(4, 0.2, 5, 8, 20),
    "claude-opus-5": price(5, 0.5, 6.25, 10, 25),
    "claude-opus-4-8": price(5, 0.5, 6.25, 10, 25),
    "claude-opus-4-7": price(5, 0.5, 6.25, 10, 25),
    "claude-opus-4-6": price(5, 0.5, 6.25, 10, 25),
    "claude-opus-4-5": price(5, 0.5, 6.25, 10, 25),
    "claude-sonnet-5-6": price(2, 0.1, 2.5, 4, 10),
    "claude-sonnet-5-5": price(2, 0.1, 2.5, 4, 10),
    "claude-sonnet-5": price(2, 0.2, 2.5, 4, 10),
    "claude-sonnet-4-6": price(3, 0.3, 3.75, 6, 15),
    "claude-sonnet-4-5": price(3, 0.3, 3.75, 6, 15),
    "claude-haiku-5-5": price(0.1, 0.01, 0.125, 0.2, 0.5, {
      long: { above: 100_000, input: 5, output: 5 },
    }),
    "claude-haiku-4-5": price(1, 0.1, 1.25, 2, 5),
  },
  codex: {
    "gpt-6.3-astra": price(8, 0.4, 10, 20, 40, OPENAI_LONG),
    "gpt-6.2-astra": price(8, 0.4, 10, 20, 40, OPENAI_LONG),
    "gpt-6.2-sol": price(2, 0.1, 2.5, 5, 10, OPENAI_LONG),
    "gpt-6.1-sol": price(2, 0.1, 2.5, 5, 10, OPENAI_LONG),
    "gpt-6.1-terra": price(1, 0.05, 1.25, 2.5, 5, OPENAI_LONG),
    "gpt-6-astra": price(10, 1, 12.5, 25, 50, OPENAI_LONG),
    "gpt-6-sol": price(2, 0.2, 2.5, 5, 10, OPENAI_LONG),
    "gpt-6-luna": price(0.1, 0.01, 0.125, 0.25, 0.5, OPENAI_LONG),
    "gpt-5.6-sol": price(5, 0.5, 6.25, 12.5, 30, OPENAI_LONG),
    "gpt-5.6-terra": price(2, 0.2, 2.5, 5, 12, OPENAI_LONG),
    "gpt-5.6-luna": price(0.2, 0.02, 0.25, 0.5, 1.2, OPENAI_LONG),
    "gpt-5.5": price(5, 0.5, 5, 5, 30, { ...OPENAI_LONG, fast: 2.5 }),
    "gpt-5.4": price(2.5, 0.25, 2.5, 2.5, 15, OPENAI_LONG),
    "gpt-5.4-mini": price(0.75, 0.075, 0.75, 0.75, 4.5),
    "gpt-5.4-nano": price(0.2, 0.02, 0.2, 0.2, 1.25),
    "gpt-5.3-codex": price(1.75, 0.175, 1.75, 1.75, 14),
    "gpt-5.2": price(1.75, 0.175, 1.75, 1.75, 14),
    "gpt-5.1": price(1.25, 0.125, 1.25, 1.25, 10),
  },
};

/**
 * A model missing from the table is priced as the provider's most expensive
 * one. A new model then reaches a cap too early, never too late, and the
 * report names it so that someone adds its price.
 */
const FALLBACK: Record<PoolProvider, ModelPrice> = {
  claude: PRICES.claude["claude-fable-5"]!,
  codex: PRICES.codex["gpt-6-astra"]!,
};

const SNAPSHOT_DATE = /-(?:\d{8}|\d{4}-\d{2}-\d{2})$/u;

function lookUp(provider: PoolProvider, model: string): ModelPrice | undefined {
  const table = PRICES[provider];
  const name = Object.hasOwn(table, model)
    ? model
    : model.replace(SNAPSHOT_DATE, "");
  return Object.hasOwn(table, name) ? table[name] : undefined;
}

export function isPriced(provider: PoolProvider, model: string): boolean {
  return lookUp(provider, model) !== undefined;
}

export function rateFor(
  provider: PoolProvider,
  model: string,
  fast: boolean,
  tokens: TokenCounts,
): Rate {
  const { long } = lookUp(provider, model) ?? FALLBACK[provider];
  const prompt =
    tokens.input +
    tokens.cacheRead +
    tokens.cacheWriteShort +
    tokens.cacheWriteLong;
  if (long !== null && prompt > long.above) return fast ? "fast-long" : "long";
  return fast ? "fast" : "standard";
}

export function costUsd(
  provider: PoolProvider,
  model: string,
  rate: Rate,
  tokens: TokenCounts,
): number {
  const card = lookUp(provider, model) ?? FALLBACK[provider];
  const isLong = rate === "long" || rate === "fast-long";
  const fast = rate === "fast" || rate === "fast-long" ? card.fast : 1;
  const promptCost =
    tokens.input * card.input +
    tokens.cacheRead * card.cacheRead +
    tokens.cacheWriteShort * card.cacheWriteShort +
    tokens.cacheWriteLong * card.cacheWriteLong;
  return (
    (fast *
      (promptCost * (isLong ? (card.long?.input ?? 1) : 1) +
        tokens.output *
          card.output *
          (isLong ? (card.long?.output ?? 1) : 1))) /
    1_000_000
  );
}
