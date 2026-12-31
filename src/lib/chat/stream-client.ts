"use client";

import type {
  ChatStreamDone,
  ChatStreamMeta,
  ChatStreamStatus,
  ChatStreamToolOutput,
} from "./sse";

export interface ChatStreamHandlers {
  onMeta?: (data: ChatStreamMeta) => void;
  onStatus?: (data: ChatStreamStatus) => void;
  onDelta?: (text: string) => void;
  onToolOutput?: (data: ChatStreamToolOutput) => void;
  onDone?: (data: ChatStreamDone) => void;
  onError?: (message: string) => void;
}

export async function consumeChatStream(
  body: ReadableStream<Uint8Array>,
  handlers: ChatStreamHandlers,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  const dispatch = (block: string) => {
    const lines = block.split("\n");
    let event = "message";
    let dataLine = "";

    for (const line of lines) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim();
      } else if (line.startsWith("data:")) {
        dataLine += line.slice(5).trim();
      }
    }

    if (!dataLine) return;

    let payload: unknown;
    try {
      payload = JSON.parse(dataLine) as unknown;
    } catch {
      return;
    }

    switch (event) {
      case "meta":
        handlers.onMeta?.(payload as ChatStreamMeta);
        break;
      case "status":
        handlers.onStatus?.(payload as ChatStreamStatus);
        break;
      case "delta": {
        const text = (payload as { text?: string }).text ?? "";
        if (text) handlers.onDelta?.(text);
        break;
      }
      case "tool_output":
        handlers.onToolOutput?.(payload as ChatStreamToolOutput);
        break;
      case "done":
        handlers.onDone?.(payload as ChatStreamDone);
        break;
      case "error": {
        const message =
          (payload as { message?: string }).message ?? "Stream failed";
        handlers.onError?.(message);
        break;
      }
      default:
        break;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let splitAt = buffer.indexOf("\n\n");
    while (splitAt !== -1) {
      const block = buffer.slice(0, splitAt);
      buffer = buffer.slice(splitAt + 2);
      if (block.trim()) dispatch(block);
      splitAt = buffer.indexOf("\n\n");
    }
  }

  if (buffer.trim()) dispatch(buffer);
}
