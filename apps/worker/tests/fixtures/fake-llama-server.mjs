/**
 * Stub llama-server for worker tests (Task 4).
 *
 * Mimics the two endpoints `LlamacppBackend` needs: `GET /health` and the SSE
 * `POST /completion` stream. It never downloads anything; the test points the
 * worker at `process.execPath` and injects this file as the first argv entry.
 */
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';

const args = process.argv.slice(2);

function flag(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

if (process.env.STUB_LLAMA_ARGS_FILE) {
  writeFileSync(process.env.STUB_LLAMA_ARGS_FILE, JSON.stringify(args));
}

const port = Number(flag('--port'));
const content = process.env.STUB_LLAMA_CONTENT ?? 'Hello from the stub llama server';
const pieces = process.env.STUB_LLAMA_PIECES
  ? JSON.parse(process.env.STUB_LLAMA_PIECES)
  : [content];
const delayMs = Number(process.env.STUB_LLAMA_DELAY_MS ?? '0');
const holdOpen = process.env.STUB_LLAMA_HOLD === '1';

const server = createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  if (request.method === 'POST' && request.url === '/completion') {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      if (process.env.STUB_LLAMA_BODY_FILE) {
        writeFileSync(process.env.STUB_LLAMA_BODY_FILE, body);
      }
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = null;
      }
      if (
        parsed === null ||
        parsed.stream !== true ||
        typeof parsed.prompt !== 'string'
      ) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'bad request' }));
        return;
      }

      response.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });

      let index = 0;
      const send = () => {
        if (response.destroyed) {
          return;
        }
        if (index < pieces.length) {
          response.write(
            `data: ${JSON.stringify({ content: pieces[index] })}\n\n`,
          );
          index += 1;
          setTimeout(send, delayMs);
          return;
        }
        if (holdOpen) {
          // Abort test: keep the stream open until the client kills us.
          return;
        }
        response.write('data: [DONE]\n\n');
        response.end();
      };
      setTimeout(send, delayMs);
    });
    return;
  }

  response.writeHead(404, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ error: 'not found' }));
});

server.listen(port, '127.0.0.1');
