/**
 * OpenAI-compatible Server-Sent Events framing (Task 8).
 *
 * Each event is a single `data:` line followed by a blank line. The gateway
 * writes one chunk per executor token, then the `[DONE]` sentinel; fatal
 * errors use a JSON `error` object instead of the sentinel so clients can
 * distinguish a completed stream from a failed one.
 */

export interface ChunkInput {
  id: string;
  created: number;
  model: string;
  content: string;
  /** OpenAI choice index; the gateway only emits one choice (0). */
  index: number;
}

export interface ChatCompletionChunk {
  id: string;
  object: 'chat.completion.chunk';
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: { content: string };
  }>;
}

export function formatChunk(input: ChunkInput): string {
  const chunk: ChatCompletionChunk = {
    id: input.id,
    object: 'chat.completion.chunk',
    created: input.created,
    model: input.model,
    choices: [
      {
        index: input.index,
        delta: { content: input.content },
      },
    ],
  };
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

export function formatDone(): string {
  return 'data: [DONE]\n\n';
}

export function formatError(code: string, message: string): string {
  return `data: ${JSON.stringify({ error: { code, message } })}\n\n`;
}
