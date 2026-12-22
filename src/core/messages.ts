export type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;

export interface JsonObject {
    readonly [key: string]: JsonValue;
}

export interface ProviderMetadata {
    readonly provider: string;
    readonly data: JsonObject;
}

// Content blocks

export interface TextContent {
    readonly type: "text";
    readonly text: string;
    readonly metadata?: ProviderMetadata;
}

export interface ImageContent {
    readonly type: "image";
    readonly mimeType: string;
    /** Raw base64-encoded image bytes, without a data URI prefix. */
    readonly data: string;
}

export interface ThinkingContent {
    readonly type: "thinking";
    readonly text: string;
    readonly metadata?: ProviderMetadata;
}

// Tool calls

export type ToolArguments =
    | {
        readonly status: "parsed";
        readonly value: JsonObject;
    }
    | {
        readonly status: "invalid";
        readonly raw: string;
        readonly error: string;
    };

export interface ToolCall {
    readonly type: "tool_call";
    readonly id: string;
    readonly name: string;
    readonly arguments: ToolArguments;
    readonly metadata?: ProviderMetadata;
}

// Content unions

export type UserContent = TextContent | ImageContent;

export type AssistantContent = TextContent | ThinkingContent | ToolCall;

export type ToolResultContent = TextContent | ImageContent;

// Messages

export interface UserMessage {
    readonly role: "user";
    readonly content: readonly UserContent[];
}

export interface AssistantMessage {
    readonly role: "assistant";
    readonly content: readonly AssistantContent[];
    readonly metadata?: ProviderMetadata;
}

export interface ToolResultMessage {
    readonly role: "tool";
    readonly toolCallId: string;
    readonly toolName: string;
    readonly content: readonly ToolResultContent[];
    readonly isError: boolean;
}

export type Message = UserMessage | AssistantMessage | ToolResultMessage;

// Conversation context

export interface ConversationContext {
    readonly systemPrompt: string;
    readonly messages: readonly Message[];
}
