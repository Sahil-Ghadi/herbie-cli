import { describe, expect, expectTypeOf, it } from "vitest";
import type {
  AssistantContent,
  AssistantMessage,
  ConversationContext,
  ImageContent,
  JsonObject,
  JsonValue,
  Message,
  ProviderMetadata,
  TextContent,
  ThinkingContent,
  ToolArguments,
  ToolCall,
  ToolResultContent,
  ToolResultMessage,
  UserContent,
  UserMessage,
} from "../../src/core/messages.js";

function describeUserContent(block: UserContent): string {
  switch (block.type) {
    case "text":
      return `text:${block.text}`;
    case "image":
      return `image:${block.mimeType}`;
    default: {
      const exhaustive: never = block;
      return exhaustive;
    }
  }
}

function describeAssistantContent(block: AssistantContent): string {
  switch (block.type) {
    case "text":
      return `text:${block.text}`;
    case "thinking":
      return `thinking:${block.text}`;
    case "tool_call":
      return `tool_call:${block.id}:${block.name}:${block.arguments.status}`;
    default: {
      const exhaustive: never = block;
      return exhaustive;
    }
  }
}

function describeToolResultContent(block: ToolResultContent): string {
  switch (block.type) {
    case "text":
      return `text:${block.text}`;
    case "image":
      return `image:${block.mimeType}`;
    default: {
      const exhaustive: never = block;
      return exhaustive;
    }
  }
}

function describeMessage(message: Message): string {
  switch (message.role) {
    case "user":
      return `user:[${message.content.map(describeUserContent).join(",")}]`;
    case "assistant":
      return `assistant:[${message.content.map(describeAssistantContent).join(",")}]`;
    case "tool":
      return `tool:${message.toolCallId}:${message.toolName}:${message.isError ? "err" : "ok"}:[${message.content.map(describeToolResultContent).join(",")}]`;
    default: {
      const exhaustive: never = message;
      return exhaustive;
    }
  }
}

function formatToolArguments(args: ToolArguments): string {
  switch (args.status) {
    case "parsed":
      return `parsed:${JSON.stringify(args.value)}`;
    case "invalid":
      return `invalid:${args.error}:${args.raw}`;
    default: {
      const exhaustive: never = args;
      return exhaustive;
    }
  }
}

describe("core message architecture", () => {
  it("supports all message and content block types with exhaustive discrimination", () => {
    const textBlock: TextContent = {
      type: "text",
      text: "Inspect this screenshot and fix the layout.",
    };
    const imageBlock: ImageContent = {
      type: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
    };
    const thinkingBlock: ThinkingContent = {
      type: "thinking",
      text: "I should inspect the CSS file first.",
    };
    const toolCallBlock: ToolCall = {
      type: "tool_call",
      id: "call_1",
      name: "read_file",
      arguments: {
        status: "parsed",
        value: { path: "src/styles.css" },
      },
    };

    const userMessage: UserMessage = {
      role: "user",
      content: [textBlock, imageBlock],
    };
    const assistantMessage: AssistantMessage = {
      role: "assistant",
      content: [thinkingBlock, { type: "text", text: "Reading styles..." }, toolCallBlock],
    };
    const toolResultMessage: ToolResultMessage = {
      role: "tool",
      toolCallId: "call_1",
      toolName: "read_file",
      content: [
        { type: "text", text: "body { margin: 0; }" },
        { type: "image", mimeType: "image/png", data: "renderedPreviewBase64" },
      ],
      isError: false,
    };

    const messages: readonly Message[] = [userMessage, assistantMessage, toolResultMessage];

    expect(messages.map(describeMessage)).toEqual([
      "user:[text:Inspect this screenshot and fix the layout.,image:image/png]",
      "assistant:[thinking:I should inspect the CSS file first.,text:Reading styles...,tool_call:call_1:read_file:parsed]",
      "tool:call_1:read_file:ok:[text:body { margin: 0; },image:image/png]",
    ]);

    expectTypeOf(userMessage).toExtend<Message>();
    expectTypeOf(assistantMessage).toExtend<Message>();
    expectTypeOf(toolResultMessage).toExtend<Message>();
    expectTypeOf<Message["role"]>().toEqualTypeOf<"user" | "assistant" | "tool">();
    expectTypeOf<UserContent["type"]>().toEqualTypeOf<"text" | "image">();
    expectTypeOf<AssistantContent["type"]>().toEqualTypeOf<"text" | "thinking" | "tool_call">();
    expectTypeOf<ToolResultContent["type"]>().toEqualTypeOf<"text" | "image">();
  });

  it("preserves order of multiple interleaved thinking, text, and tool-call blocks", () => {
    const assistantMessage: AssistantMessage = {
      role: "assistant",
      content: [
        { type: "thinking", text: "Need both package.json and tsconfig.json." },
        { type: "text", text: "First, I will read package.json." },
        {
          type: "tool_call",
          id: "call_pkg",
          name: "read_file",
          arguments: { status: "parsed", value: { path: "package.json" } },
        },
        { type: "text", text: "Next, I will also check tsconfig.json." },
        {
          type: "tool_call",
          id: "call_ts",
          name: "read_file",
          arguments: { status: "parsed", value: { path: "tsconfig.json" } },
        },
        { type: "text", text: "Waiting for file contents." },
      ],
    };

    expect(assistantMessage.content.map((block) => block.type)).toEqual([
      "thinking",
      "text",
      "tool_call",
      "text",
      "tool_call",
      "text",
    ]);

    const toolCalls = assistantMessage.content.filter(
      (block): block is ToolCall => block.type === "tool_call",
    );
    expect(toolCalls.map((call) => call.id)).toEqual(["call_pkg", "call_ts"]);
  });

  it("models both valid parsed JSON arguments and invalid raw tool arguments", () => {
    const nestedJson: JsonObject = {
      path: "src/core/messages.ts",
      lineRange: [1, 50],
      includeMetadata: true,
      encoding: null,
      options: {
        strict: true,
        depth: 2,
        tags: ["core", "messages"],
      },
    };

    const parsedArgs: ToolArguments = {
      status: "parsed",
      value: nestedJson,
    };

    const invalidArgs: ToolArguments = {
      status: "invalid",
      raw: '{"path": "src/core/messages.ts", "lineRange": [1,',
      error: "Unexpected end of JSON input",
    };

    const validCall: ToolCall = {
      type: "tool_call",
      id: "call_valid",
      name: "read_file",
      arguments: parsedArgs,
    };
    const invalidCall: ToolCall = {
      type: "tool_call",
      id: "call_invalid",
      name: "read_file",
      arguments: invalidArgs,
    };

    expect(formatToolArguments(validCall.arguments)).toBe(`parsed:${JSON.stringify(nestedJson)}`);
    expect(formatToolArguments(invalidCall.arguments)).toBe(
      'invalid:Unexpected end of JSON input:{"path": "src/core/messages.ts", "lineRange": [1,',
    );

    if (validCall.arguments.status === "parsed") {
      expectTypeOf(validCall.arguments.value).toEqualTypeOf<JsonObject>();
    }
    if (invalidCall.arguments.status === "invalid") {
      expectTypeOf(invalidCall.arguments.raw).toEqualTypeOf<string>();
      expectTypeOf(invalidCall.arguments.error).toEqualTypeOf<string>();
    }

    const compileTimeInvalidArgShapes = () => {
      const badParsedWithRaw: ToolArguments = {
        status: "parsed",
        // @ts-expect-error parsed arguments require value, not raw
        raw: "{}",
      };

      const badInvalidWithValue: ToolArguments = {
        status: "invalid",
        raw: "{bad",
        error: "SyntaxError",
        // @ts-expect-error invalid arguments cannot carry parsed value
        value: {},
      };

      const nonJsonFunctionValue: JsonObject = {
        // @ts-expect-error functions are not valid JsonValue members
        callback: () => "nope",
      };

      const nonJsonUndefinedValue: JsonObject = {
        // @ts-expect-error undefined is not a valid JsonValue member
        missing: undefined,
      };

      // @ts-expect-error bigint is not a valid JsonValue member
      const nonJsonBigIntValue: JsonValue = 10n;

      return [
        badParsedWithRaw,
        badInvalidWithValue,
        nonJsonFunctionValue,
        nonJsonUndefinedValue,
        nonJsonBigIntValue,
      ];
    };

    expect(typeof compileTimeInvalidArgShapes).toBe("function");
  });

  it("matches tool results by both toolCallId and toolName across success and error outcomes", () => {
    const assistantMessage: AssistantMessage = {
      role: "assistant",
      content: [
        {
          type: "tool_call",
          id: "call_read_1",
          name: "read_file",
          arguments: { status: "parsed", value: { path: "README.md" } },
        },
        {
          type: "tool_call",
          id: "call_exec_2",
          name: "run_tests",
          arguments: { status: "parsed", value: { filter: "messages" } },
        },
      ],
    };

    const results: readonly ToolResultMessage[] = [
      {
        role: "tool",
        toolCallId: "call_exec_2",
        toolName: "run_tests",
        content: [{ type: "text", text: "1 test failed in messages.test.ts" }],
        isError: true,
      },
      {
        role: "tool",
        toolCallId: "call_read_1",
        toolName: "read_file",
        content: [{ type: "text", text: "# herbie-cli" }],
        isError: false,
      },
    ];

    const callsById = new Map<string, ToolCall>(
      assistantMessage.content
        .filter((block): block is ToolCall => block.type === "tool_call")
        .map((call) => [call.id, call]),
    );

    const matched = results.map((result) => {
      const call = callsById.get(result.toolCallId);
      return {
        result,
        call,
        idMatched: call !== undefined,
        nameMatched: call?.name === result.toolName,
      };
    });

    expect(matched.every((entry) => entry.idMatched && entry.nameMatched)).toBe(true);
    expect(matched[0]?.result.isError).toBe(true);
    expect(matched[1]?.result.isError).toBe(false);

    const mismatchedNameResult: ToolResultMessage = {
      role: "tool",
      toolCallId: "call_read_1",
      toolName: "write_file",
      content: [{ type: "text", text: "wrong tool name" }],
      isError: true,
    };
    expect(callsById.get(mismatchedNameResult.toolCallId)?.name).not.toBe(
      mismatchedNameResult.toolName,
    );

    const unknownIdResult: ToolResultMessage = {
      role: "tool",
      toolCallId: "call_unknown",
      toolName: "read_file",
      content: [{ type: "text", text: "orphan result" }],
      isError: true,
    };
    expect(callsById.has(unknownIdResult.toolCallId)).toBe(false);
  });

  it("round-trips full conversation context through JSON serialization and preserves metadata", () => {
    const thinkingMeta: ProviderMetadata = {
      provider: "anthropic",
      data: {
        signature: "sig_abc123",
        budgetTokens: 2048,
      },
    };
    const textMeta: ProviderMetadata = {
      provider: "openai",
      data: {
        annotations: [{ type: "file_citation", index: 0 }],
      },
    };
    const toolCallMeta: ProviderMetadata = {
      provider: "google",
      data: {
        thoughtSignature: "ts_xyz789",
      },
    };
    const assistantMeta: ProviderMetadata = {
      provider: "anthropic",
      data: {
        messageId: "msg_01XYZ",
        stopReason: "tool_use",
      },
    };

    const context: ConversationContext = {
      systemPrompt: "You are Herbie, a strict TypeScript coding agent.",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Check README.md and parse the broken call." },
            { type: "image", mimeType: "image/jpeg", data: "/9j/4AAQSkZJRg==" },
          ],
        },
        {
          role: "assistant",
          metadata: assistantMeta,
          content: [
            {
              type: "thinking",
              text: "I will invoke read_file and inspect the output.",
              metadata: thinkingMeta,
            },
            {
              type: "text",
              text: "Checking README.md now.",
              metadata: textMeta,
            },
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              arguments: { status: "parsed", value: { path: "README.md", maxLines: 50 } },
              metadata: toolCallMeta,
            },
            {
              type: "tool_call",
              id: "call_2",
              name: "edit_file",
              arguments: {
                status: "invalid",
                raw: '{"path": "README.md",',
                error: "Unexpected end of JSON input",
              },
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "call_1",
          toolName: "read_file",
          content: [{ type: "text", text: "# herbie-cli" }],
          isError: false,
        },
        {
          role: "tool",
          toolCallId: "call_2",
          toolName: "edit_file",
          content: [{ type: "text", text: "Invalid JSON arguments: Unexpected end of JSON input" }],
          isError: true,
        },
        {
          role: "assistant",
          content: [{ type: "text", text: "README.md was read; retrying edit_file." }],
        },
      ],
    };

    const serialized = JSON.stringify(context);
    const deserialized: unknown = JSON.parse(serialized);

    expect(deserialized).toEqual(context);

    // Verify provider metadata namespaces and payloads survive serialization intact.
    const roundTripped = deserialized as ConversationContext;
    const assistantTurn = roundTripped.messages[1];
    expect(assistantTurn?.role).toBe("assistant");
    if (assistantTurn?.role === "assistant") {
      expect(assistantTurn.metadata).toEqual(assistantMeta);
      expect(assistantTurn.metadata?.provider).toBe("anthropic");

      const [thinking, text, call1, call2] = assistantTurn.content;
      expect(thinking?.type === "thinking" ? thinking.metadata : undefined).toEqual(thinkingMeta);
      expect(text?.type === "text" ? text.metadata : undefined).toEqual(textMeta);
      expect(call1?.type === "tool_call" ? call1.metadata : undefined).toEqual(toolCallMeta);
      expect(call2?.type === "tool_call" && "metadata" in call2).toBe(false);
    }

    // Omitted optional metadata on final assistant message remains omitted after round-trip.
    const finalTurn = roundTripped.messages[4];
    expect(finalTurn !== undefined && "metadata" in finalTurn).toBe(false);
  });

  it("does not rely on TypeScript interfaces for runtime JSON validation", () => {
    const malformedJson = JSON.stringify({
      systemPrompt: 42,
      messages: [{ role: "tool", content: "not-an-array" }],
    });

    const parsed: unknown = JSON.parse(malformedJson);
    expect(parsed).toEqual({
      systemPrompt: 42,
      messages: [{ role: "tool", content: "not-an-array" }],
    });
  });

  it("keeps systemPrompt separate from conversation history messages", () => {
    const initialContext: ConversationContext = {
      systemPrompt: "Always keep core independent of CLI.",
      messages: [
        { role: "user", content: [{ type: "text", text: "Hello" }] },
        { role: "assistant", content: [{ type: "text", text: "Hi!" }] },
      ],
    };

    // Replacing/compacting messages leaves systemPrompt intact and independent.
    const compactedContext: ConversationContext = {
      ...initialContext,
      messages: initialContext.messages.slice(-1),
    };

    expect(compactedContext.systemPrompt).toBe("Always keep core independent of CLI.");
    expect(compactedContext.messages).toHaveLength(1);
    expect(compactedContext.messages[0]?.role).toBe("assistant");

    expectTypeOf<ConversationContext["systemPrompt"]>().toEqualTypeOf<string>();
    expectTypeOf<ConversationContext["messages"]>().toEqualTypeOf<readonly Message[]>();
  });

  it("enforces compile-time immutability across context, messages, blocks, arguments, and metadata", () => {
    const compileTimeImmutabilityChecks = (
      context: ConversationContext,
      userMessage: UserMessage,
      assistantMessage: AssistantMessage,
      toolResultMessage: ToolResultMessage,
      textBlock: TextContent,
      imageBlock: ImageContent,
      thinkingBlock: ThinkingContent,
      toolCall: ToolCall,
      metadata: ProviderMetadata,
      jsonArray: readonly JsonValue[],
      jsonObject: JsonObject,
    ) => {
      // @ts-expect-error systemPrompt is readonly
      context.systemPrompt = "changed";
      // @ts-expect-error messages array is readonly
      context.messages.push(userMessage);
      // @ts-expect-error messages elements cannot be reassigned
      context.messages[0] = userMessage;

      // @ts-expect-error UserMessage.content is readonly
      userMessage.content.push(textBlock);
      // @ts-expect-error AssistantMessage.content is readonly
      assistantMessage.content.push(toolCall);
      // @ts-expect-error ToolResultMessage.content is readonly
      toolResultMessage.content.push(imageBlock);
      // @ts-expect-error ToolResultMessage.isError is readonly
      toolResultMessage.isError = true;
      // @ts-expect-error ToolResultMessage.toolName is readonly
      toolResultMessage.toolName = "other";

      // @ts-expect-error TextContent.text is readonly
      textBlock.text = "mutated";
      // @ts-expect-error ImageContent.mimeType is readonly
      imageBlock.mimeType = "image/webp";
      // @ts-expect-error ThinkingContent.text is readonly
      thinkingBlock.text = "mutated";
      // @ts-expect-error ToolCall.name is readonly
      toolCall.name = "mutated";

      if (toolCall.arguments.status === "parsed") {
        // @ts-expect-error parsed arguments value object properties are readonly
        toolCall.arguments.value.path = "mutated.ts";
      } else {
        // @ts-expect-error invalid arguments raw string is readonly
        toolCall.arguments.raw = "mutated";
        // @ts-expect-error invalid arguments error string is readonly
        toolCall.arguments.error = "mutated";
      }

      // @ts-expect-error ProviderMetadata.provider is readonly
      metadata.provider = "other";
      // @ts-expect-error ProviderMetadata.data properties are readonly
      metadata.data.key = "mutated";

      // @ts-expect-error readonly JsonValue[] cannot be mutated
      jsonArray.push("x");
      // @ts-expect-error JsonObject index properties are readonly
      jsonObject.key = "mutated";
    };

    expect(typeof compileTimeImmutabilityChecks).toBe("function");
  });

  it("rejects unsupported content block types, message roles, and exact-optional violations at compile time", () => {
    const compileTimeRejectionChecks = () => {
      const userWithThinking: UserMessage = {
        role: "user",
        content: [
          // @ts-expect-error ThinkingContent is not allowed in UserMessage
          { type: "thinking", text: "Users do not emit thinking blocks" },
        ],
      };

      const userWithToolCall: UserMessage = {
        role: "user",
        content: [
          {
            // @ts-expect-error ToolCall is not allowed in UserMessage
            type: "tool_call",
            id: "call_1",
            name: "read_file",
            arguments: { status: "parsed", value: {} },
          },
        ],
      };

      const assistantWithImage: AssistantMessage = {
        role: "assistant",
        content: [
          // @ts-expect-error ImageContent is not allowed in AssistantMessage
          { type: "image", mimeType: "image/png", data: "abc" },
        ],
      };

      const toolResultWithThinking: ToolResultMessage = {
        role: "tool",
        toolCallId: "call_1",
        toolName: "read_file",
        content: [
          // @ts-expect-error ThinkingContent is not allowed in ToolResultMessage
          { type: "thinking", text: "Not allowed in tool results" },
        ],
        isError: false,
      };

      const toolResultWithToolCall: ToolResultMessage = {
        role: "tool",
        toolCallId: "call_1",
        toolName: "read_file",
        content: [
          {
            // @ts-expect-error ToolCall is not allowed in ToolResultMessage
            type: "tool_call",
            id: "call_nested",
            name: "read_file",
            arguments: { status: "parsed", value: {} },
          },
        ],
        isError: false,
      };

      const unknownUserContent: UserContent = {
        // @ts-expect-error audio is not a supported content block type
        type: "audio",
        mimeType: "audio/wav",
        data: "abc",
      };

      const unknownAssistantContent: AssistantContent = {
        // @ts-expect-error file is not a supported AssistantContent block type
        type: "file",
        path: "README.md",
      };

      const unknownToolResultContent: ToolResultContent = {
        // @ts-expect-error resource is not a supported ToolResultContent block type
        type: "resource",
        uri: "file:///README.md",
      };

      const systemMessageInHistory: Message = {
        // @ts-expect-error system messages belong in ConversationContext.systemPrompt, not Message[]
        role: "system",
        content: [{ type: "text", text: "System prompt" }],
      };

      // @ts-expect-error exactOptionalPropertyTypes disallows explicit metadata: undefined
      const explicitUndefinedMetadata: TextContent = {
        type: "text",
        text: "Hello",
        metadata: undefined,
      };

      return [
        userWithThinking,
        userWithToolCall,
        assistantWithImage,
        toolResultWithThinking,
        toolResultWithToolCall,
        unknownUserContent,
        unknownAssistantContent,
        unknownToolResultContent,
        systemMessageInHistory,
        explicitUndefinedMetadata,
      ];
    };

    expect(typeof compileTimeRejectionChecks).toBe("function");
  });
});
