#!/usr/bin/env node
/**
 * Reference subprocess backend for the EasyAI worker (worker-execution plan,
 * Task 4).
 *
 * Protocol: the worker writes one JSON line `{prompt, maxTokens}` to stdin and
 * closes it. This script echoes the prompt's words back as NDJSON
 * `{token, index}` lines on stdout, one per line, and exits 0. It is the seam
 * where real model weights will plug in; it is not a model.
 *
 * Prompt text is never logged: this process only reads it from stdin and
 * converts it to output tokens.
 */

const MAX_TOKENS_FALLBACK = 512;

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
});
process.stdin.on('end', () => {
  let prompt = input;
  let maxTokens = MAX_TOKENS_FALLBACK;

  const trimmed = input.trim();
  if (trimmed.startsWith('{')) {
    try {
      const request = JSON.parse(trimmed);
      if (request && typeof request.prompt === 'string') {
        prompt = request.prompt;
      }
      if (Number.isInteger(request?.maxTokens) && request.maxTokens >= 0) {
        maxTokens = request.maxTokens;
      }
    } catch {
      // Fall back to echoing the raw stdin text.
    }
  }

  const words = prompt.split(/\s+/).filter((word) => word.length > 0);
  const limit = Math.min(words.length, maxTokens);
  for (let index = 0; index < limit; index += 1) {
    process.stdout.write(`${JSON.stringify({ token: words[index], index })}\n`);
  }
  process.exitCode = 0;
});
