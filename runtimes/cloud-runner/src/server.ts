import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer as httpServer, type IncomingMessage } from 'node:http';
import type { Runner } from './runner.js';

const digest = (token: string) => createHash('sha256').update(token).digest();
const MAX_HEADERS = 32;
const MAX_HEADER_BYTES = 8 * 1024;

// /wake and /health take no body. Refuse one instead of reading it.
const hasBody = ({ headers }: IncomingMessage) =>
  headers['transfer-encoding'] !== undefined || Number(headers['content-length'] ?? 0) !== 0;

export function createServer(token: string, runner: Pick<Runner, 'wake'>) {
  const expected = digest(token);
  const server = httpServer({ headersTimeout: 5_000, requestTimeout: 5_000, maxHeaderSize: MAX_HEADER_BYTES }, (request, response) => {
    if (hasBody(request)) {
      response.writeHead(413, { connection: 'close' }).end();
      return;
    }
    request.resume();
    if (request.method === 'GET' && request.url === '/health') {
      response.writeHead(200).end();
      return;
    }
    if (request.method !== 'POST' || request.url !== '/wake') {
      response.writeHead(404).end();
      return;
    }
    const supplied = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_~.+/=-]{32,256})$/i)?.[1];
    if (!supplied || !timingSafeEqual(digest(supplied), expected)) {
      response.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
      return;
    }
    runner.wake();
    response.writeHead(202).end();
  });
  server.maxHeadersCount = MAX_HEADERS;
  return server;
}
