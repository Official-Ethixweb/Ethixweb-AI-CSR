import type { AiCompletionChunk, AiCompletionRequest } from "../domain/ai-provider.port";
import { AnthropicAdapter } from "./anthropic.adapter";

function sseResponse(status: number, body: string): Response {
  return new Response(body, { status });
}

async function collect(chunks: AsyncIterable<AiCompletionChunk>): Promise<AiCompletionChunk[]> {
  const result: AiCompletionChunk[] = [];
  for await (const chunk of chunks) {
    result.push(chunk);
  }
  return result;
}

function baseRequest(): AiCompletionRequest {
  return {
    model: "claude-sonnet-5",
    systemPrompt: "You are a CSR.",
    messages: [{ role: "user", content: "hi" }],
  };
}

describe("AnthropicAdapter", () => {
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn();
    global.fetch = fetchMock;
  });

  it("streams text_delta events and terminates on message_delta stop_reason end_turn", async () => {
    const body =
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hello"}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":" there"}}\n\n' +
      'data: {"type":"content_block_stop","index":0}\n\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n';
    fetchMock.mockResolvedValueOnce(sseResponse(200, body));
    const adapter = new AnthropicAdapter("test-key");

    const chunks = await collect(adapter.streamCompletion(baseRequest()));

    expect(chunks).toEqual([
      { type: "text_delta", text: "Hello" },
      { type: "text_delta", text: " there" },
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  it("assembles a tool_use content block's input_json_delta fragments into one tool_call chunk", async () => {
    const body =
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_1","name":"searchCustomer"}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"phone\\":"}}\n\n' +
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"\\"+15551234567\\"}"}}\n\n' +
      'data: {"type":"content_block_stop","index":0}\n\n' +
      'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n';
    fetchMock.mockResolvedValueOnce(sseResponse(200, body));
    const adapter = new AnthropicAdapter("test-key");

    const chunks = await collect(adapter.streamCompletion(baseRequest()));

    expect(chunks).toEqual([
      { type: "tool_call_started", name: "searchCustomer" },
      {
        type: "tool_call",
        toolCall: { id: "toolu_1", name: "searchCustomer", arguments: { phone: "+15551234567" } },
      },
      { type: "done", stopReason: "tool_use" },
    ]);
  });

  it("yields a retryable error chunk on a 529 (overloaded) response", async () => {
    fetchMock.mockResolvedValueOnce(sseResponse(529, "overloaded"));
    const adapter = new AnthropicAdapter("test-key");

    const chunks = await collect(adapter.streamCompletion(baseRequest()));

    expect(chunks).toEqual([{ type: "error", message: expect.any(String), retryable: true }]);
  });

  it("sends the system prompt as a top-level field, not a message", async () => {
    fetchMock.mockResolvedValueOnce(sseResponse(200, ""));
    const adapter = new AnthropicAdapter("test-key");

    await collect(adapter.streamCompletion(baseRequest()));

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentBody = JSON.parse(init.body as string) as {
      system: Array<{ type: string; text: string }>;
      messages: Array<{ role: string; content: Array<{ type: string; text: string }> }>;
    };
    expect(sentBody.system[0]?.text).toBe("You are a CSR.");
    expect(sentBody.messages).toEqual([
      { role: "user", content: [expect.objectContaining({ type: "text", text: "hi" })] },
    ]);
  });

  /**
   * FOUND LIVE, not hypothetical: a real call's history crossed
   * context-window.ts's DEFAULT_MAX_MESSAGES, which prepends a synthetic
   * role:"system" compaction summary into conversation history. Before this
   * fix, that message fell through to the generic mapping branch and was
   * sent verbatim as `{ role: "system", ... }` inside `messages` — Anthropic
   * rejects role "system" anywhere in `messages` (only the top-level
   * `system` parameter is valid), a 400 on that turn AND every subsequent
   * turn for the rest of the call, since the summary message never leaves
   * history once added.
   */
  it('never sends role "system" inside messages — a mid-history compaction summary (context-window.ts) is folded into a user turn instead', async () => {
    fetchMock.mockResolvedValueOnce(sseResponse(200, ""));
    const adapter = new AnthropicAdapter("test-key");
    const request: AiCompletionRequest = {
      ...baseRequest(),
      messages: [
        { role: "system", content: "[Earlier in this call — 12 message(s) summarized] ..." },
        { role: "user", content: "so about that quote" },
      ],
    };

    await collect(adapter.streamCompletion(request));

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const sentBody = JSON.parse(init.body as string) as {
      messages: Array<{ role: string; content: Array<{ type: string; text: string }> }>;
    };
    expect(sentBody.messages.map((message) => message.role)).toEqual(["user", "user"]);
    expect(sentBody.messages[0]?.content[0]?.text).toContain("summarized");
  });

  /**
   * Regression coverage for a real cost-optimization finding: docs/03 §1
   * itself documents that the system prompt is assembled once per call
   * specifically so provider-side caching is effective, but no
   * `cache_control` breakpoint was ever actually set — every turn re-billed
   * the full prefix at full price instead of the ~0.1x cached rate. Two
   * breakpoints are the correct shape for a multi-turn call: one on the
   * static system+tools prefix, one on the growing message tail so the
   * NEXT turn's identical history hits cache too.
   */
  describe("prompt caching (cost optimization)", () => {
    it("marks the system prompt with an ephemeral cache breakpoint", async () => {
      fetchMock.mockResolvedValueOnce(sseResponse(200, ""));
      const adapter = new AnthropicAdapter("test-key");

      await collect(adapter.streamCompletion(baseRequest()));

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const sentBody = JSON.parse(init.body as string) as {
        system: Array<{ cache_control?: { type: string } }>;
      };
      expect(sentBody.system[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    });

    it("splits the per-call runtime context into its own UNCACHED block, so the stable part is shared across calls", async () => {
      fetchMock.mockResolvedValueOnce(sseResponse(200, ""));
      const adapter = new AnthropicAdapter("test-key");
      const systemPrompt =
        "[PLATFORM BASE — shared, versioned]\nBe helpful.\n\n" +
        "[RUNTIME CONTEXT]\nCurrent time: 2026-09-14T13:30:21.005Z. Caller ANI: +15551234567.";

      await collect(adapter.streamCompletion({ ...baseRequest(), systemPrompt }));

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const sentBody = JSON.parse(init.body as string) as {
        system: Array<{ text: string; cache_control?: { type: string; ttl?: string } }>;
      };
      expect(sentBody.system).toHaveLength(2);
      expect(sentBody.system[0]?.text).toBe("[PLATFORM BASE — shared, versioned]\nBe helpful.");
      expect(sentBody.system[0]?.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
      expect(sentBody.system[1]?.text).toContain("Caller ANI: +15551234567");
      expect(sentBody.system[1]?.cache_control).toBeUndefined();
      // The model still receives the exact same text, just in two blocks.
      expect(sentBody.system.map((b) => b.text).join("")).toBe(systemPrompt);
    });

    it("two calls with different times and callers send an IDENTICAL cached block", async () => {
      fetchMock.mockResolvedValue(sseResponse(200, ""));
      const adapter = new AnthropicAdapter("test-key");
      const base = "[PLATFORM BASE — shared, versioned]\nBe helpful.\n\n[RUNTIME CONTEXT]\n";

      await collect(
        adapter.streamCompletion({
          ...baseRequest(),
          systemPrompt: `${base}Current time: 09:00. Caller ANI: +1111.`,
        }),
      );
      await collect(
        adapter.streamCompletion({
          ...baseRequest(),
          systemPrompt: `${base}Current time: 17:45. Caller ANI: +2222.`,
        }),
      );

      const cached = fetchMock.mock.calls.map(
        ([, init]) =>
          (JSON.parse((init as RequestInit).body as string) as { system: Array<{ text: string }> })
            .system[0]?.text,
      );
      expect(cached[0]).toBe(cached[1]);
    });

    it("marks only the LAST message's LAST content block with a cache breakpoint, not every message", async () => {
      fetchMock.mockResolvedValueOnce(sseResponse(200, ""));
      const adapter = new AnthropicAdapter("test-key");
      const request: AiCompletionRequest = {
        ...baseRequest(),
        messages: [
          { role: "user", content: "first turn" },
          { role: "assistant", content: "first reply" },
          { role: "user", content: "second turn" },
        ],
      };

      await collect(adapter.streamCompletion(request));

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const sentBody = JSON.parse(init.body as string) as {
        messages: Array<{ content: Array<{ cache_control?: { type: string } }> }>;
      };
      expect(sentBody.messages[0]?.content[0]?.cache_control).toBeUndefined();
      expect(sentBody.messages[1]?.content[0]?.cache_control).toBeUndefined();
      expect(sentBody.messages[2]?.content[0]?.cache_control).toEqual({ type: "ephemeral" });
    });

    it("does not crash when messages is empty (the very first request has no prior history)", async () => {
      fetchMock.mockResolvedValueOnce(sseResponse(200, ""));
      const adapter = new AnthropicAdapter("test-key");
      const request: AiCompletionRequest = { ...baseRequest(), messages: [] };

      await expect(collect(adapter.streamCompletion(request))).resolves.toEqual([]);

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const sentBody = JSON.parse(init.body as string) as { messages: unknown[] };
      expect(sentBody.messages).toEqual([]);
    });

    it("marks the cache breakpoint on a tool_result message when it is the last message (barge-in mid-tool-loop)", async () => {
      fetchMock.mockResolvedValueOnce(sseResponse(200, ""));
      const adapter = new AnthropicAdapter("test-key");
      const request: AiCompletionRequest = {
        ...baseRequest(),
        messages: [
          { role: "user", content: "search for jane" },
          { role: "tool", content: '{"found":true}', toolCallId: "toolu_1" },
        ],
      };

      await collect(adapter.streamCompletion(request));

      const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      const sentBody = JSON.parse(init.body as string) as {
        messages: Array<{ content: Array<{ cache_control?: { type: string } }> }>;
      };
      expect(sentBody.messages[1]?.content[0]?.cache_control).toEqual({ type: "ephemeral" });
    });
  });
});

describe("AnthropicAdapter on Claude Haiku 5.5", () => {
  let fetchMock: jest.Mock;
  const sentBody = () =>
    JSON.parse((fetchMock.mock.calls[0] as [string, RequestInit])[1].body as string) as Record<
      string,
      unknown
    >;

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue(sseResponse(200, ""));
    global.fetch = fetchMock;
    delete process.env["ANTHROPIC_EFFORT"];
    delete process.env["ANTHROPIC_THINKING"];
  });

  it("turns thinking off and uses low effort by default, the fastest setting for a phone turn", async () => {
    await collect(
      new AnthropicAdapter("k").streamCompletion({ ...baseRequest(), model: "claude-haiku-5-5" }),
    );
    const body = sentBody();
    expect(body["thinking"]).toEqual({ type: "disabled" });
    expect(body["output_config"]).toEqual({ effort: "low" });
    expect(body).not.toHaveProperty("temperature");
  });

  it("lets the environment raise effort or turn adaptive thinking on", async () => {
    process.env["ANTHROPIC_EFFORT"] = "medium";
    process.env["ANTHROPIC_THINKING"] = "adaptive";
    await collect(
      new AnthropicAdapter("k").streamCompletion({ ...baseRequest(), model: "claude-haiku-5-5" }),
    );
    expect(sentBody()["thinking"]).toEqual({ type: "adaptive" });
    expect(sentBody()["output_config"]).toEqual({ effort: "medium" });
    delete process.env["ANTHROPIC_EFFORT"];
    delete process.env["ANTHROPIC_THINKING"];
  });

  it("sends neither field to Claude Haiku 4.5, which rejects effort", async () => {
    await collect(
      new AnthropicAdapter("k").streamCompletion({ ...baseRequest(), model: "claude-haiku-4-5" }),
    );
    expect(sentBody()).not.toHaveProperty("thinking");
    expect(sentBody()).not.toHaveProperty("output_config");
  });

  it("reports a refusal as a failed completion, never as an empty reply", async () => {
    fetchMock.mockResolvedValueOnce(
      sseResponse(200, 'data: {"type":"message_delta","delta":{"stop_reason":"refusal"}}\n\n'),
    );
    const chunks = await collect(
      new AnthropicAdapter("k").streamCompletion({ ...baseRequest(), model: "claude-haiku-5-5" }),
    );
    expect(chunks).toEqual([
      { type: "error", message: "anthropic: model declined (refusal)", retryable: false },
    ]);
  });
});
