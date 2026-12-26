import { describe, expect, it } from "vitest";
import {
  meterResponse,
  type ResponseUsage,
  type UsageFormat,
} from "./usage-meter.js";

const encoder = new TextEncoder();

function sse(events: readonly object[], lineEnd = "\n"): string {
  return events
    .map(
      (event) =>
        `event: ${(event as { type: string }).type}${lineEnd}data: ${JSON.stringify(event)}${lineEnd}${lineEnd}`,
    )
    .join("");
}

function chunked(bytes: Uint8Array, size: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let start = 0; start < bytes.length; start += size)
    chunks.push(bytes.slice(start, start + size));
  return chunks;
}

function streamOf(
  chunks: readonly Uint8Array[],
  contentType = "text/event-stream; charset=utf-8",
): Response {
  let index = 0;
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[index];
        index += 1;
        if (chunk === undefined) controller.close();
        else controller.enqueue(chunk);
      },
    }),
    { headers: { "content-type": contentType, "x-request-id": "req-1" } },
  );
}

async function meter(response: Response, format: UsageFormat) {
  const seen: ResponseUsage[] = [];
  const metered = meterResponse(response, format, (usage) => seen.push(usage));
  const bytes = new Uint8Array(await metered.arrayBuffer());
  return { metered, bytes, seen };
}

const CLAUDE_STREAM = [
  {
    type: "message_start",
    message: {
      model: "claude-opus-5-6",
      usage: {
        input_tokens: 4,
        cache_creation_input_tokens: 700,
        cache_read_input_tokens: 9_000,
        cache_creation: {
          ephemeral_5m_input_tokens: 100,
          ephemeral_1h_input_tokens: 600,
        },
        output_tokens: 1,
      },
    },
  },
  { type: "ping" },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: 'é "message_delta" \n\n data: {}' },
  },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { input_tokens: null, output_tokens: 250 },
  },
  { type: "message_stop" },
];

const OPENAI_COMPLETED = {
  type: "response.completed",
  response: {
    model: "gpt-6.2-sol",
    service_tier: "priority",
    usage: {
      input_tokens: 1_000,
      input_tokens_details: {
        cached_tokens: 600,
        cache_write_tokens: 150,
        cache_write_tokens_details: { ttl_30m_tokens: 100, ttl_12h_tokens: 50 },
      },
      output_tokens: 80,
    },
  },
};

describe("meterResponse", () => {
  it.each([1, 2, 7, 64, 100_000])(
    "counts a Claude stream and passes its bytes through in chunks of %i",
    async (size) => {
      const source = encoder.encode(sse(CLAUDE_STREAM));
      const { metered, bytes, seen } = await meter(
        streamOf(chunked(source, size)),
        "anthropic-messages",
      );
      expect(Buffer.from(bytes).equals(Buffer.from(source))).toBe(true);
      expect(metered.headers.get("x-request-id")).toBe("req-1");
      expect(seen).toEqual([
        {
          complete: true,
          entries: [
            {
              model: "claude-opus-5-6",
              fast: false,
              input: 4,
              cacheRead: 9_000,
              cacheWriteShort: 100,
              cacheWriteLong: 600,
              output: 250,
            },
          ],
        },
      ]);
    },
  );

  it("reads events whose lines end in CRLF", async () => {
    const { seen } = await meter(
      streamOf(chunked(encoder.encode(sse(CLAUDE_STREAM, "\r\n")), 3)),
      "anthropic-messages",
    );
    expect(seen[0]).toMatchObject({
      complete: true,
      entries: [{ output: 250 }],
    });
  });

  it("bills an advisor run, which the top-level totals leave out, to its own model", async () => {
    const run = (type: string, output: number, extra: object = {}) => ({
      type,
      input_tokens: 2,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 0,
      output_tokens: output,
      ...extra,
    });
    const { seen } = await meter(
      Response.json({
        model: "claude-sonnet-5-6",
        usage: {
          input_tokens: 4,
          cache_read_input_tokens: 20,
          output_tokens: 30,
          speed: "fast",
          iterations: [
            run("message", 10),
            run("advisor_message", 500, { model: "claude-opus-5-6" }),
            run("message", 20),
          ],
        },
      }),
      "anthropic-messages",
    );
    expect(
      seen[0]?.entries.map(({ model, output, fast }) => [model, output, fast]),
    ).toEqual([
      ["claude-sonnet-5-6", 10, true],
      ["claude-opus-5-6", 500, false],
      ["claude-sonnet-5-6", 20, true],
    ]);
  });

  it("subtracts OpenAI's cached and cache-write tokens from its input total", async () => {
    const { seen } = await meter(
      streamOf(
        chunked(
          encoder.encode(
            sse([
              { type: "response.created", response: { usage: null } },
              { type: "response.output_text.delta", delta: "hi" },
              OPENAI_COMPLETED,
            ]),
          ),
          11,
        ),
      ),
      "openai-responses",
    );
    expect(seen).toEqual([
      {
        complete: true,
        entries: [
          {
            model: "gpt-6.2-sol",
            fast: true,
            input: 250,
            cacheRead: 600,
            cacheWriteShort: 100,
            cacheWriteLong: 50,
            output: 80,
          },
        ],
      },
    ]);
  });

  it("counts a stream whose response does not say that it is one", async () => {
    const response = streamOf([encoder.encode(sse([OPENAI_COMPLETED]))]);
    response.headers.delete("content-type");
    const { seen } = await meter(response, "openai-responses");
    expect(seen[0]).toMatchObject({
      complete: true,
      entries: [{ output: 80 }],
    });
  });

  it("reads events that carry no event name", async () => {
    const { seen } = await meter(
      streamOf([
        encoder.encode(
          `data: {"type":"response.created"}\n\ndata: ${JSON.stringify(OPENAI_COMPLETED)}\n\n`,
        ),
      ]),
      "openai-responses",
    );
    expect(seen[0]?.complete).toBe(true);
  });

  it.each([
    ["before its first running total", 3, 1],
    ["between a running total and the end", 4, 250],
  ])(
    "reports a Claude stream cancelled %s as incomplete",
    async (_when, events, output) => {
      let cancelled: unknown = null;
      const seen: ResponseUsage[] = [];
      const metered = meterResponse(
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) =>
              controller.enqueue(
                encoder.encode(sse(CLAUDE_STREAM.slice(0, events))),
              ),
            cancel: (reason) => {
              cancelled = reason;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
        "anthropic-messages",
        (usage) => seen.push(usage),
      );
      const reader = metered.body!.getReader();
      await reader.read();
      await reader.cancel("stop");
      expect(cancelled).toBe("stop");
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        complete: false,
        entries: [{ cacheRead: 9_000, output }],
      });
    },
  );

  it("passes an upstream failure on and reports a stream without usage", async () => {
    const seen: ResponseUsage[] = [];
    let pulls = 0;
    const metered = meterResponse(
      new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            pulls += 1;
            if (pulls === 1) controller.enqueue(encoder.encode(": hello\n\n"));
            else controller.error(new Error("socket closed"));
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
      "openai-responses",
      (usage) => seen.push(usage),
    );
    await expect(metered.text()).rejects.toThrow("socket closed");
    expect(seen).toEqual([{ complete: false, entries: [] }]);
  });

  it("survives data that is not JSON", async () => {
    const { bytes, seen } = await meter(
      streamOf([encoder.encode("event: message_delta\ndata: {oops\n\n")]),
      "anthropic-messages",
    );
    expect(bytes.length).toBeGreaterThan(0);
    expect(seen).toEqual([{ complete: false, entries: [] }]);
  });
});
