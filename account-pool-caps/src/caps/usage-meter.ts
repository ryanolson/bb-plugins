import type { TokenCounts } from "./prices.js";

/** Tokens one model used while it produced a response. */
export interface ModelUsage extends TokenCounts {
  model: string;
  fast: boolean;
}

export interface ResponseUsage {
  /** One entry per model run, because an advisor or fallback bills on its own. */
  entries: ModelUsage[];
  /** False when the response ended before the provider reported final usage. */
  complete: boolean;
}

export type UsageFormat = "anthropic-messages" | "openai-responses";

type JsonObject = Record<string, unknown>;

/** `response.completed` repeats the whole output, so it can be large. */
const MAX_EVENT_BYTES = 32 * 1024 * 1024;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;

const USAGE_EVENTS: Record<UsageFormat, ReadonlySet<string>> = {
  "anthropic-messages": new Set([
    "message_start",
    "message_delta",
    "message_stop",
  ]),
  "openai-responses": new Set([
    "response.completed",
    "response.incomplete",
    "response.failed",
  ]),
};

function object(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

function anthropicTokens(usage: JsonObject): TokenCounts {
  const cacheWriteLong = count(
    object(usage.cache_creation)?.ephemeral_1h_input_tokens,
  );
  return {
    input: count(usage.input_tokens),
    cacheRead: count(usage.cache_read_input_tokens),
    cacheWriteShort: Math.max(
      0,
      count(usage.cache_creation_input_tokens) - cacheWriteLong,
    ),
    cacheWriteLong,
    output: count(usage.output_tokens),
  };
}

/**
 * `usage.iterations` lists every billed model run. The top-level totals leave
 * out advisor and compaction runs, so they are used only without it.
 */
function anthropicEntries(model: string, usage: JsonObject): ModelUsage[] {
  const iterations = Array.isArray(usage.iterations)
    ? usage.iterations.map(object).filter((entry) => entry !== null)
    : [];
  return (iterations.length > 0 ? iterations : [usage]).map((entry) => {
    const entryModel = text(entry.model) ?? model;
    return {
      model: entryModel,
      fast:
        (entryModel === model ? (entry.speed ?? usage.speed) : entry.speed) ===
        "fast",
      ...anthropicTokens(entry),
    };
  });
}

function openAiEntry(response: JsonObject): ModelUsage | null {
  const usage = object(response.usage);
  if (usage === null) return null;
  const details = object(usage.input_tokens_details);
  const cacheRead = count(details?.cached_tokens);
  const cacheWrite = count(details?.cache_write_tokens);
  const cacheWriteLong = Math.min(
    cacheWrite,
    count(object(details?.cache_write_tokens_details)?.ttl_12h_tokens),
  );
  return {
    model: text(response.model) ?? "unknown",
    fast:
      response.service_tier === "priority" || response.service_tier === "fast",
    // OpenAI's input_tokens includes the cached and cache-write tokens.
    input: Math.max(0, count(usage.input_tokens) - cacheRead - cacheWrite),
    cacheRead,
    cacheWriteShort: cacheWrite - cacheWriteLong,
    cacheWriteLong,
    output: count(usage.output_tokens),
  };
}

class UsageReader {
  private model = "unknown";
  private usage: JsonObject | null = null;
  private openAi: ModelUsage | null = null;
  private complete = false;

  constructor(private readonly format: UsageFormat) {}

  readBody(json: string): void {
    const body = object(JSON.parse(json));
    if (body === null) return;
    if (this.format === "openai-responses") {
      this.openAi = openAiEntry(body);
      this.complete = this.openAi !== null;
      return;
    }
    this.readMessage(body);
    this.complete = this.usage !== null;
  }

  /** True for the event that ends the response. */
  readEvent(json: string): boolean {
    const event = object(JSON.parse(json));
    const type = text(event?.type);
    if (event === null || type === null) return false;
    if (!USAGE_EVENTS[this.format].has(type)) return false;
    if (this.format === "openai-responses") {
      this.openAi = openAiEntry(object(event.response) ?? {});
      this.complete = this.openAi !== null;
      return true;
    }
    if (type === "message_stop") {
      this.complete = this.usage !== null;
      return true;
    }
    if (type === "message_start") {
      this.readMessage(object(event.message) ?? {});
    } else {
      const usage = object(event.usage);
      if (usage === null) return false;
      // These counts are running totals, so they replace the earlier ones.
      this.usage = {
        ...this.usage,
        ...Object.fromEntries(
          Object.entries(usage).filter(([, value]) => value !== null),
        ),
      };
    }
    return false;
  }

  result(): ResponseUsage {
    const entries =
      this.format === "openai-responses"
        ? this.openAi === null
          ? []
          : [this.openAi]
        : this.usage === null
          ? []
          : anthropicEntries(this.model, this.usage);
    return { entries, complete: this.complete };
  }

  private readMessage(message: JsonObject): void {
    this.model = text(message.model) ?? this.model;
    this.usage = object(message.usage);
  }
}

/**
 * Finds the few server-sent events that carry usage. Text deltas are most of a
 * stream, so their data lines are skipped by length and never copied.
 */
class EventScanner {
  private readonly decoder = new TextDecoder();
  private line: Uint8Array[] = [];
  private lineBytes = 0;
  private lineIsBlank = true;
  private data: string[] = [];
  private eventBytes = 0;
  private skipping = false;

  constructor(
    private readonly wanted: ReadonlySet<string>,
    private readonly onEvent: (data: string) => void,
  ) {}

  push(chunk: Uint8Array): void {
    let start = 0;
    while (start < chunk.length) {
      const lineFeed = chunk.indexOf(LINE_FEED, start);
      const end = lineFeed === -1 ? chunk.length : lineFeed;
      if (end > start) this.append(chunk, start, end);
      if (lineFeed === -1) return;
      this.endLine();
      start = lineFeed + 1;
    }
  }

  private append(chunk: Uint8Array, start: number, end: number): void {
    if (end - start > 1 || chunk[start] !== CARRIAGE_RETURN)
      this.lineIsBlank = false;
    if (this.skipping) return;
    this.lineBytes += end - start;
    this.eventBytes += end - start;
    if (this.eventBytes > MAX_EVENT_BYTES) {
      this.skipEvent();
      return;
    }
    // The caller hands the chunk on to the client, so keep a copy.
    this.line.push(chunk.slice(start, end));
  }

  private endLine(): void {
    if (this.lineIsBlank) {
      if (!this.skipping && this.data.length > 0)
        this.onEvent(this.data.join("\n"));
      this.data = [];
      this.eventBytes = 0;
      this.skipping = false;
    } else if (!this.skipping) this.readLine(this.takeLine());
    this.line = [];
    this.lineBytes = 0;
    this.lineIsBlank = true;
  }

  private takeLine(): string {
    const [first] = this.line;
    if (this.line.length === 1 && first !== undefined)
      return this.decoder.decode(first);
    const joined = new Uint8Array(this.lineBytes);
    let offset = 0;
    for (const part of this.line) {
      joined.set(part, offset);
      offset += part.length;
    }
    return this.decoder.decode(joined);
  }

  private readLine(line: string): void {
    const colon = line.indexOf(":");
    if (colon <= 0) return;
    const field = line.slice(0, colon);
    const value = line.slice(colon + 1).trim();
    if (field === "event" && !this.wanted.has(value)) this.skipEvent();
    else if (field === "data") this.data.push(value);
  }

  private skipEvent(): void {
    this.skipping = true;
    this.data = [];
    this.line = [];
  }
}

/** A reply is one JSON body only when it says so. Agents ask for streams. */
function isJson(headers: Headers): boolean {
  return /^\s*application\/json\b/iu.test(headers.get("content-type") ?? "");
}

/**
 * Returns the response with the same bytes, and calls `onUsage` once: before the
 * client gets the event that ends the response, so that its next request sees
 * the new total, or when the body ends, fails, or is cancelled without one. A
 * parse failure only makes the usage incomplete; it cannot reach the client.
 */
export function meterResponse(
  response: Response,
  format: UsageFormat,
  onUsage: (usage: ResponseUsage) => void,
): Response {
  if (response.body === null) return response;
  const reader = response.body.getReader();
  const usage = new UsageReader(format);
  const attempt = (step: () => void) => {
    try {
      step();
    } catch {
      // The response is counted as incomplete unless later events have usage.
    }
  };
  const scanner = isJson(response.headers)
    ? null
    : new EventScanner(USAGE_EVENTS[format], (data) =>
        attempt(() => {
          if (usage.readEvent(data)) finish(true);
        }),
      );
  const body: Uint8Array[] = [];
  let bodyBytes = 0;
  let finished = false;
  const finish = (ended: boolean) => {
    if (finished) return;
    finished = true;
    if (scanner === null && ended && bodyBytes <= MAX_EVENT_BYTES)
      attempt(() => usage.readBody(Buffer.concat(body).toString("utf8")));
    onUsage(usage.result());
  };
  return new Response(
    new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          let chunk: Awaited<ReturnType<typeof reader.read>>;
          try {
            chunk = await reader.read();
          } catch (error) {
            finish(false);
            controller.error(error);
            return;
          }
          if (chunk.done) {
            finish(true);
            controller.close();
            return;
          }
          if (scanner !== null) scanner.push(chunk.value);
          else {
            bodyBytes += chunk.value.length;
            if (bodyBytes <= MAX_EVENT_BYTES) body.push(chunk.value.slice());
          }
          controller.enqueue(chunk.value);
        },
        async cancel(reason) {
          finish(false);
          await reader.cancel(reason);
        },
      },
      // Read the provider only when the client reads, as without the meter.
      { highWaterMark: 0 },
    ),
    {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    },
  );
}
