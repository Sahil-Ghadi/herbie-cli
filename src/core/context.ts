import type { ModelRef } from "../providers/types.js";
import type {
  AssistantContent,
  AssistantMessage,
  ConversationContext,
  Message,
} from "./messages.js";

export function createConversationContext(systemPrompt: string): ConversationContext {
  return {
    systemPrompt,
    messages: [],
  };
}

export function appendMessage(context: ConversationContext, message: Message): ConversationContext {
  return {
    systemPrompt: context.systemPrompt,
    messages: [...context.messages, message],
  };
}

export function appendUserText(context: ConversationContext, text: string): ConversationContext {
  return appendMessage(context, {
    role: "user",
    content: [{ type: "text", text }],
  });
}

export function clearMessages(context: ConversationContext): ConversationContext {
  return {
    systemPrompt: context.systemPrompt,
    messages: [],
  };
}

/**
 * Strips provider- and model-specific metadata (and thinking traces) from
 * historical messages when switching providers or models so opaque provider
 * tokens or foreign signatures are never replayed incompatibly.
 */
export function sanitizeMessagesForModelSwitch(
  messages: readonly Message[],
  previousModel: ModelRef,
  nextModel: ModelRef,
): { readonly messages: readonly Message[]; readonly sanitized: boolean } {
  const providerChanged = previousModel.provider !== nextModel.provider;
  const modelChanged = previousModel.id !== nextModel.id;

  if (!providerChanged && !modelChanged) {
    return { messages, sanitized: false };
  }

  let sanitized = false;
  const nextMessages: Message[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      let userChanged = false;
      const cleanedContent = message.content.map((block) => {
        if (block.type === "text" && block.metadata !== undefined) {
          userChanged = true;
          sanitized = true;
          return { type: "text" as const, text: block.text };
        }
        return block;
      });
      nextMessages.push(userChanged ? { role: "user", content: cleanedContent } : message);
      continue;
    }

    if (message.role === "tool") {
      let toolChanged = false;
      const cleanedContent = message.content.map((block) => {
        if (block.type === "text" && block.metadata !== undefined) {
          toolChanged = true;
          sanitized = true;
          return { type: "text" as const, text: block.text };
        }
        return block;
      });
      nextMessages.push(
        toolChanged
          ? {
              role: "tool",
              toolCallId: message.toolCallId,
              toolName: message.toolName,
              content: cleanedContent,
              isError: message.isError,
            }
          : message,
      );
      continue;
    }

    let assistantChanged = message.metadata !== undefined;
    if (assistantChanged) {
      sanitized = true;
    }

    const cleanedBlocks: AssistantContent[] = [];
    for (const block of message.content) {
      if (block.type === "thinking") {
        assistantChanged = true;
        sanitized = true;
        continue;
      }

      if (block.type === "text") {
        if (block.metadata !== undefined) {
          assistantChanged = true;
          sanitized = true;
          cleanedBlocks.push({ type: "text", text: block.text });
        } else {
          cleanedBlocks.push(block);
        }
        continue;
      }

      if (block.metadata !== undefined) {
        assistantChanged = true;
        sanitized = true;
        cleanedBlocks.push({
          type: "tool_call",
          id: block.id,
          name: block.name,
          arguments: block.arguments,
        });
      } else {
        cleanedBlocks.push(block);
      }
    }

    if (!assistantChanged) {
      nextMessages.push(message);
    } else if (cleanedBlocks.length > 0) {
      const cleanedAssistant: AssistantMessage = {
        role: "assistant",
        content: cleanedBlocks,
      };
      nextMessages.push(cleanedAssistant);
    }
  }

  return { messages: nextMessages, sanitized };
}
