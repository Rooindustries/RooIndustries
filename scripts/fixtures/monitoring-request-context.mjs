import { AsyncLocalStorage } from 'node:async_hooks';
import { appendFileSync } from 'node:fs';
import http from 'node:http';

const log = process.env.ROO_WAIT_UNTIL_LOG;
if (log) {
  const requests = new AsyncLocalStorage();
  globalThis[Symbol.for('@vercel/request-context')] = { get: () => requests.getStore() };
  const emit = http.Server.prototype.emit;
  http.Server.prototype.emit = function (event, request, ...rest) {
    const id = event === 'request' && request.headers['x-fixture-request'];
    if (!id) return emit.call(this, event, request, ...rest);
    const settle = () => appendFileSync(log, `${JSON.stringify({ id, at: Date.now() })}\n`);
    return requests.run({ waitUntil: task => Promise.resolve(task).then(settle, settle) }, () => emit.call(this, event, request, ...rest));
  };
}
