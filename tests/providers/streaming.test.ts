import { describe, expect, it } from "vitest";
import { GroqProvider } from "../../src/providers/groq.js";
import { OllamaProvider } from "../../src/providers/ollama.js";
import type { FetchLike } from "../../src/providers/shared/http.js";
import { parseNdjsonLines, parseSseDataEvents } from "../../src/providers/shared/streams.js";
import type { ProviderRequest, ProviderStreamEvent } from "../../src/providers/types.js";

const FAKE_GROQ_KEY = "gsk_streamTestFakeKey1234567890";

function streamFromByteSlices(slices: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const slice of slices) {
        controller.enqueue(slice);
      }
      controller.close();
    },
  });
}

function streamFromStrings(
  chunks: readonly string[],
  headers: Record<string, string> = {},
): Response {
  const encoder = new TextEncoder();
  return new Response(streamFromByteSlices(chunks.map((chunk) => encoder.encode(chunk))), {
    status: 200,
    headers,
  });
}

function splitUtf8IntoTinySlices(text: string, maxBytesPerChunk: number): Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const slices: Uint8Array[] = [];
  for (let i = 0; i < bytes.length; i += maxBytesPerChunk) {
    slices.push(bytes.subarray(i, Math.min(bytes.length, i + maxBytesPerChunk)));
  }
  return slices;
}

async function collectEvents(
  iterable: AsyncIterable<ProviderStreamEvent>,
): Promise<ProviderStreamEvent[]> {
  const events: ProviderStreamEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

function createGroqRequest(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: { provider: "groq", id: "openai/gpt-oss-120b" },
    context: {
      systemPrompt: "Be concise.",
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    },
    ...overrides,
  };
}

function createOllamaRequest(overrides: Partial<ProviderRequest> = {}): ProviderRequest {
  return {
    model: { provider: "ollama", id: "qwen3:8b" },
    context: {
      systemPrompt: "Be concise.",
      messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
    },
    ...overrides,
  };
}

describe("shared SSE and NDJSON stream parsers", () => {
  it("decodes fragmented multi-byte UTF-8 characters across arbitrary byte boundaries in SSE and NDJSON", async () => {
    const utf8Text = "Hello 🚀 日本語 café — Herbie!";
    const sseWire = `: keep-alive\r\nevent: message\r\ndata: {"text":"${utf8Text}"}\r\n\r\ndata: [DONE]\r\n\r\n`;
    const sseBody = streamFromByteSlices(splitUtf8IntoTinySlices(sseWire, 2));

    const sseEvents: string[] = [];
    for await (const payload of parseSseDataEvents(sseBody, { provider: "groq" })) {
      sseEvents.push(payload);
    }
    expect(sseEvents).toEqual([`{"text":"${utf8Text}"}`, "[DONE]"]);

    const ndjsonWire = `{"line":1,"text":"${utf8Text}"}\r\n\n{"line":2,"done":true}`;
    const ndjsonBody = streamFromByteSlices(splitUtf8IntoTinySlices(ndjsonWire, 2));

    const ndjsonLines: string[] = [];
    for await (const line of parseNdjsonLines(ndjsonBody, { provider: "ollama" })) {
      ndjsonLines.push(line);
    }
    expect(ndjsonLines).toEqual([`{"line":1,"text":"${utf8Text}"}`, '{"line":2,"done":true}']);
  });
});

describe("GroqProvider SSE streaming", () => {
  it("streams progressive text, thinking, reasoning_details metadata, usage, and rate-limit headers", async () => {
    let sentBody: Record<string, unknown> | undefined;

    const groqFetch: FetchLike = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const wire = [
        `data: ${JSON.stringify({
          id: "chatcmpl_stream_1",
          model: "openai/gpt-oss-120b",
          choices: [
            {
              index: 0,
              delta: {
                reasoning: "Thinking ",
                reasoning_details: [{ type: "signature", value: "sig_1" }],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: "chatcmpl_stream_1",
          model: "openai/gpt-oss-120b",
          choices: [{ index: 0, delta: { reasoning: "step 2." }, finish_reason: null }],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: "chatcmpl_stream_1",
          model: "openai/gpt-oss-120b",
          choices: [{ index: 0, delta: { content: "Hello " }, finish_reason: null }],
        })}\n\n`,
        `data: ${JSON.stringify({
          id: "chatcmpl_stream_1",
          model: "openai/gpt-oss-120b",
          choices: [{ index: 0, delta: { content: "🚀 world!" }, finish_reason: "stop" }],
          x_groq: {
            usage: {
              prompt_tokens: 42,
              completion_tokens: 18,
              prompt_tokens_details: { cached_tokens: 10 },
            },
          },
        })}\n\n`,
        "data: [DONE]\n\n",
      ].join("");

      return new Response(streamFromByteSlices(splitUtf8IntoTinySlices(wire, 7)), {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-ratelimit-limit-requests": "1000",
          "x-ratelimit-remaining-requests": "997",
          "x-ratelimit-limit-tokens": "8000",
          "x-ratelimit-remaining-tokens": "7940",
        },
      });
    };

    const provider = new GroqProvider({ apiKey: FAKE_GROQ_KEY, fetch: groqFetch });
    const events = await collectEvents(provider.stream(createGroqRequest()));

    expect(sentBody?.stream).toBe(true);
    expect(events.filter((e) => e.type === "thinking_delta")).toEqual([
      { type: "thinking_delta", delta: "Thinking " },
      { type: "thinking_delta", delta: "step 2." },
    ]);
    expect(events.filter((e) => e.type === "text_delta")).toEqual([
      { type: "text_delta", delta: "Hello " },
      { type: "text_delta", delta: "🚀 world!" },
    ]);
    expect(events.filter((e) => e.type === "usage")).toEqual([
      {
        type: "usage",
        usage: { inputTokens: 42, outputTokens: 18, cachedInputTokens: 10 },
      },
    ]);

    const doneEvent = events[events.length - 1];
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.response.finishReason).toBe("stop");
      expect(doneEvent.response.usage).toEqual({
        inputTokens: 42,
        outputTokens: 18,
        cachedInputTokens: 10,
      });
      expect(doneEvent.response.message.content).toEqual([
        {
          type: "thinking",
          text: "Thinking step 2.",
          metadata: {
            provider: "groq",
            data: { reasoningDetails: [{ type: "signature", value: "sig_1" }] },
          },
        },
        { type: "text", text: "Hello 🚀 world!" },
      ]);
      expect(doneEvent.response.message.metadata).toEqual({
        provider: "groq",
        data: {
          responseId: "chatcmpl_stream_1",
          rateLimit: {
            "x-ratelimit-limit-requests": "1000",
            "x-ratelimit-remaining-requests": "997",
            "x-ratelimit-limit-tokens": "8000",
            "x-ratelimit-remaining-tokens": "7940",
          },
        },
      });
    }
  });

  it("accumulates multiple fragmented tool calls and marks malformed or length-truncated calls as invalid", async () => {
    const groqFetch: FetchLike = async () =>
      streamFromStrings([
        `data: ${JSON.stringify({
          model: "openai/gpt-oss-120b",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 1,
                    id: "call_second",
                    type: "function",
                    function: { name: "read_", arguments: '{"pa' },
                  },
                  {
                    index: 0,
                    id: "call_first",
                    type: "function",
                    function: { name: "search", arguments: '{"q":' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        })}\n\n`,
        `data: ${JSON.stringify({
          model: "openai/gpt-oss-120b",
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 0, function: { arguments: '"herbie"}' } },
                  { index: 1, function: { name: "file", arguments: 'th":"broken' } },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        })}\n\n`,
        "data: [DONE]\n\n",
      ]);

    const provider = new GroqProvider({ apiKey: FAKE_GROQ_KEY, fetch: groqFetch });
    const events = await collectEvents(provider.stream(createGroqRequest()));
    const doneEvent = events.find((e) => e.type === "done");

    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.response.finishReason).toBe("tool_calls");
      expect(doneEvent.response.message.content).toEqual([
        {
          type: "tool_call",
          id: "call_first",
          name: "search",
          arguments: { status: "parsed", value: { q: "herbie" } },
        },
        expect.objectContaining({
          type: "tool_call",
          id: "call_second",
          name: "read_file",
          arguments: expect.objectContaining({
            status: "invalid",
            raw: '{"path":"broken',
          }),
        }),
      ]);
    }

    // Length-truncated tool call must never be treated as cleanly parsed/executable.
    const truncatedProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () =>
        streamFromStrings([
          `data: ${JSON.stringify({
            model: "openai/gpt-oss-120b",
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_trunc",
                      type: "function",
                      function: { name: "read_file", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: "length",
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ]),
    });
    const truncatedEvents = await collectEvents(truncatedProvider.stream(createGroqRequest()));
    const truncatedDone = truncatedEvents.find((e) => e.type === "done");
    expect(truncatedDone?.type).toBe("done");
    if (truncatedDone?.type === "done") {
      expect(truncatedDone.response.finishReason).toBe("length");
      const firstBlock = truncatedDone.response.message.content[0];
      expect(firstBlock?.type).toBe("tool_call");
      if (firstBlock?.type === "tool_call") {
        expect(firstBlock.arguments.status).toBe("invalid");
      }
    }
  });

  it("handles malformed SSE JSON, interrupted streams, timeouts, cancellation, and free-only restrictions", async () => {
    // Malformed SSE JSON
    const malformedProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () => streamFromStrings(["data: {not-json}\n\n"]),
    });
    await expect(
      collectEvents(malformedProvider.stream(createGroqRequest())),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: { provider: "groq", code: "invalid_response", retryable: false },
    });

    // Interrupted stream without finish_reason or [DONE]
    const interruptedProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      fetch: async () =>
        streamFromStrings([
          `data: ${JSON.stringify({
            model: "openai/gpt-oss-120b",
            choices: [{ index: 0, delta: { content: "Partial" }, finish_reason: null }],
          })}\n\n`,
        ]),
    });
    await expect(
      collectEvents(interruptedProvider.stream(createGroqRequest())),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: { provider: "groq", code: "network", retryable: true },
    });

    // Mid-stream read timeout
    let cancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({
              model: "openai/gpt-oss-120b",
              choices: [{ index: 0, delta: { content: "Hi" }, finish_reason: null }],
            })}\n\n`,
          ),
        );
      },
      cancel() {
        cancelled = true;
      },
    });
    const timeoutProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      timeoutMs: 25,
      fetch: async () => new Response(stalledStream, { status: 200 }),
    });
    await expect(collectEvents(timeoutProvider.stream(createGroqRequest()))).rejects.toMatchObject({
      name: "ProviderError",
      details: { provider: "groq", code: "timeout", retryable: true },
    });
    expect(cancelled).toBe(true);

    // Mid-stream AbortSignal cancellation
    const controller = new AbortController();
    let abortedCancelled = false;
    const abortableStream = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.enqueue(
          new TextEncoder().encode(
            `data: ${JSON.stringify({
              model: "openai/gpt-oss-120b",
              choices: [{ index: 0, delta: { content: "Start" }, finish_reason: null }],
            })}\n\n`,
          ),
        );
      },
      cancel() {
        abortedCancelled = true;
      },
    });
    const abortProvider = new GroqProvider({
      apiKey: FAKE_GROQ_KEY,
      timeoutMs: 5_000,
      fetch: async () => new Response(abortableStream, { status: 200 }),
    });
    const received: ProviderStreamEvent[] = [];
    await expect(
      (async () => {
        for await (const ev of abortProvider.stream(
          createGroqRequest({ options: { signal: controller.signal } }),
        )) {
          received.push(ev);
          controller.abort("stop_now");
        }
      })(),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: { provider: "groq", code: "aborted", retryable: false },
    });
    expect(received).toEqual([{ type: "text_delta", delta: "Start" }]);
    expect(abortedCancelled).toBe(true);

    // Free-only restriction enforced on stream()
    await expect(
      collectEvents(
        malformedProvider.stream(
          createGroqRequest({ model: { provider: "groq", id: "paid/enterprise-model" } }),
        ),
      ),
    ).rejects.toMatchObject({
      details: { provider: "groq", code: "unsupported_feature", retryable: false },
    });
  });
});

describe("OllamaProvider NDJSON streaming", () => {
  it("streams progressive thinking, text, tool calls, usage, and finish reason from native /api/chat", async () => {
    let sentBody: Record<string, unknown> | undefined;

    const ollamaFetch: FetchLike = async (_url, init) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      const ndjson = [
        JSON.stringify({
          model: "qwen3:8b",
          message: { role: "assistant", content: "", thinking: "Checking " },
          done: false,
        }),
        JSON.stringify({
          model: "qwen3:8b",
          message: { role: "assistant", content: "Hello ", thinking: "now." },
          done: false,
        }),
        JSON.stringify({
          model: "qwen3:8b",
          message: {
            role: "assistant",
            content: "ローカル!",
            tool_calls: [
              { function: { name: "read_file", arguments: { path: "README.md" } } },
              { id: "call_bad", function: { name: "read_file", arguments: '{"path":' } },
            ],
          },
          done: false,
        }),
        JSON.stringify({
          model: "qwen3:8b",
          message: { role: "assistant", content: "" },
          done: true,
          done_reason: "stop",
          prompt_eval_count: 55,
          eval_count: 21,
        }),
      ].join("\n");

      return new Response(streamFromByteSlices(splitUtf8IntoTinySlices(`${ndjson}\n`, 5)), {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    };

    const provider = new OllamaProvider({ fetch: ollamaFetch });
    const events = await collectEvents(provider.stream(createOllamaRequest()));

    expect(sentBody?.stream).toBe(true);
    expect(events.filter((e) => e.type === "thinking_delta")).toEqual([
      { type: "thinking_delta", delta: "Checking " },
      { type: "thinking_delta", delta: "now." },
    ]);
    expect(events.filter((e) => e.type === "text_delta")).toEqual([
      { type: "text_delta", delta: "Hello " },
      { type: "text_delta", delta: "ローカル!" },
    ]);
    expect(events.filter((e) => e.type === "usage")).toEqual([
      { type: "usage", usage: { inputTokens: 55, outputTokens: 21 } },
    ]);

    const doneEvent = events[events.length - 1];
    expect(doneEvent?.type).toBe("done");
    if (doneEvent?.type === "done") {
      expect(doneEvent.response.finishReason).toBe("tool_calls");
      expect(doneEvent.response.message.content).toEqual([
        { type: "thinking", text: "Checking now." },
        { type: "text", text: "Hello ローカル!" },
        {
          type: "tool_call",
          id: "ollama_call_0",
          name: "read_file",
          arguments: { status: "parsed", value: { path: "README.md" } },
        },
        expect.objectContaining({
          type: "tool_call",
          id: "call_bad",
          name: "read_file",
          arguments: expect.objectContaining({ status: "invalid", raw: '{"path":' }),
        }),
      ]);
    }
  });

  it("handles mid-stream Ollama errors, malformed NDJSON, incomplete streams, offline daemon, and local-only blocks", async () => {
    // Mid-stream Ollama error object
    const midStreamErr = new OllamaProvider({
      fetch: async () =>
        streamFromStrings([`${JSON.stringify({ error: "model does not support tools" })}\n`]),
    });
    await expect(collectEvents(midStreamErr.stream(createOllamaRequest()))).rejects.toMatchObject({
      name: "ProviderError",
      details: { provider: "ollama", code: "unsupported_feature", retryable: false },
    });

    // Malformed NDJSON line
    const malformed = new OllamaProvider({
      fetch: async () => streamFromStrings(["{broken-ndjson\n"]),
    });
    await expect(collectEvents(malformed.stream(createOllamaRequest()))).rejects.toMatchObject({
      details: { provider: "ollama", code: "invalid_response", retryable: false },
    });

    // Incomplete stream (no done: true)
    const incomplete = new OllamaProvider({
      fetch: async () =>
        streamFromStrings([
          `${JSON.stringify({ model: "qwen3:8b", message: { role: "assistant", content: "Half" }, done: false })}\n`,
        ]),
    });
    await expect(collectEvents(incomplete.stream(createOllamaRequest()))).rejects.toMatchObject({
      details: { provider: "ollama", code: "network", retryable: true },
    });

    // Connection refused wraps with helpful ollama serve hint
    const offline = new OllamaProvider({
      fetch: async () => {
        throw new TypeError("fetch failed: ECONNREFUSED");
      },
    });
    await expect(collectEvents(offline.stream(createOllamaRequest()))).rejects.toThrow(
      /ollama serve/i,
    );

    // Local-only cloud tag restriction on stream()
    await expect(
      collectEvents(
        offline.stream(createOllamaRequest({ model: { provider: "ollama", id: "qwen3:cloud" } })),
      ),
    ).rejects.toMatchObject({
      details: { provider: "ollama", code: "unsupported_feature", retryable: false },
    });
  });

  it("never marks length-truncated Ollama tool calls as parsed", async () => {
    const provider = new OllamaProvider({
      fetch: async () =>
        streamFromStrings([
          `${JSON.stringify({
            model: "qwen3:8b",
            message: {
              role: "assistant",
              content: "",
              tool_calls: [{ function: { name: "read_file", arguments: { path: "a.ts" } } }],
            },
            done: true,
            done_reason: "length",
          })}\n`,
        ]),
    });

    const events = await collectEvents(provider.stream(createOllamaRequest()));
    const done = events.find((e) => e.type === "done");
    expect(done?.type).toBe("done");
    if (done?.type === "done") {
      expect(done.response.finishReason).toBe("length");
      const block = done.response.message.content[0];
      expect(block?.type).toBe("tool_call");
      if (block?.type === "tool_call") {
        expect(block.arguments.status).toBe("invalid");
      }
    }
  });

  it("propagates mid-stream abort to the underlying fetch AbortSignal and cleans up listeners", async () => {
    const callerController = new AbortController();
    let fetchSignal: AbortSignal | undefined;
    let streamCancelled = false;

    const stallingFetch: FetchLike = async (_url, init) => {
      fetchSignal = init?.signal ?? undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `${JSON.stringify({
                model: "qwen3:8b",
                message: { role: "assistant", content: "Hello" },
                done: false,
              })}\n`,
            ),
          );
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    };

    const provider = new OllamaProvider({ fetch: stallingFetch, timeoutMs: 5_000 });
    await expect(
      (async () => {
        for await (const event of provider.stream(
          createOllamaRequest({ options: { signal: callerController.signal } }),
        )) {
          if (event.type === "text_delta") {
            callerController.abort("user_abort_mid_stream");
          }
        }
      })(),
    ).rejects.toMatchObject({
      name: "ProviderError",
      details: { provider: "ollama", code: "aborted", retryable: false },
    });

    expect(fetchSignal?.aborted).toBe(true);
    expect(streamCancelled).toBe(true);
  });
});
