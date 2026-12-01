import { createServer, type IncomingMessage, type Server } from 'node:http';
import { Readable } from 'node:stream';
import type { Handler } from './handler.ts';

/** Serves a fetch-style handler from Node's HTTP server (Docker, Cloud Run, k8s). */
export function serveNode(handler: Handler, options: { port: number; host?: string }): Server {
  const server = createServer(async (req, res) => {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      const response = await handler(toRequest(req, controller.signal));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) {
        Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).pipe(res);
      } else {
        res.end();
      }
    } catch (e) {
      console.error(e);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  server.listen(options.port, options.host);
  return server;
}

function toRequest(req: IncomingMessage, signal: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) value.forEach(v => headers.append(name, v));
    else if (value !== undefined) headers.set(name, value);
  }
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(url, {
    method: req.method,
    headers,
    signal,
    ...(hasBody && { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' }),
  });
}

/**
 * The caller's address behind Google's front end, which appends it as the
 * last X-Forwarded-For entry. Earlier entries are client-supplied and ignored.
 */
export function lastForwardedFor(request: Request): string {
  const header = request.headers.get('x-forwarded-for');
  return header?.split(',').at(-1)?.trim() || 'unknown';
}
