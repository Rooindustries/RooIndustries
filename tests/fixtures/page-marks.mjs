import http from "node:http";

const marks = (globalThis[Symbol.for("roo.test.pageMarks")] ||= { at: 0 });
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, request, response, ...rest) {
  if (event !== "request" || request?.headers?.["x-roo-test-mark-pages"] !== "1") return emit.call(this, event, request, response, ...rest);
  marks.at = Date.now();
  response.writeHead(200);
  response.end("ok");
  return true;
};
