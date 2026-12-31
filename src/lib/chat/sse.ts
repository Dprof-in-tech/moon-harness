/** Keep-alive interval, under Cloudflare's ~100s origin idle window. */
export const CHAT_STREAM_HEARTBEAT_MS = 25_000;

const encoder = new TextEncoder();

export type ChatStreamEvent =
  | { event: "meta"; data: ChatStreamMeta }
  | { event: "status"; data: ChatStreamStatus }
  | { event: "delta"; data: { text: string } }
  | { event: "tool_output"; data: ChatStreamToolOutput }
  | { event: "done"; data: ChatStreamDone }
  | { event: "error"; data: { message: string } }
  | { event: "ping"; data: { t: number } };

export interface ChatStreamMeta {
  session_id: string;
  is_new_session: boolean;
}

export interface ChatStreamStatus {
  phase: "routing" | "preparing" | "answering" | "analytics" | "tool";
  message?: string;
  tool?: string;
}

/**
 * Live output from a tool that runs a command (currently the sandbox tools).
 * A run starts with a `command` event, streams `text` chunks, and ends with
 * `done: true` (plus `exitCode` or `error`).
 */
export interface ChatStreamToolOutput {
  /** Unique per command invocation; the client groups chunks by it. */
  runId: string;
  tool: string;
  /** Present on the first event of a run. */
  command?: string;
  stream?: "stdout" | "stderr";
  text?: string;
  done?: boolean;
  exitCode?: number;
  error?: string;
}

export interface ChatStreamDone {
  answer: string;
  resolved: boolean;
  escalated: boolean;
  sources: Array<{ title: string; url: string }>;
  session_id: string;
  is_new_session: boolean;
  model?: string;
}

export class ChatStreamWriter {
  constructor(
    private controller: ReadableStreamDefaultController<Uint8Array>,
  ) {}

  send<E extends ChatStreamEvent["event"]>(
    event: E,
    data: Extract<ChatStreamEvent, { event: E }>["data"],
  ) {
    this.controller.enqueue(
      encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`),
    );
  }

  ping() {
    this.send("ping", { t: Date.now() });
  }
}

export function chatStreamResponseHeaders(): HeadersInit {
  return {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  };
}

/** Split a completed string into chunks for progressive display (analytics path). */
export function chunkTextForStream(text: string, size = 120): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks;
}
