import { readFile } from "node:fs/promises";
import { createServer as httpServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createReviewer } from "./lib/reviewer.mjs";
import { readingInboxMarkdown } from "./lib/export.mjs";
import { createReadingStore } from "./lib/readings.mjs";
import { RequestError } from "./lib/request-error.mjs";

const root = dirname(fileURLToPath(import.meta.url));
const localhost = "127.0.0.1";
const files = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/network.css", ["network.css", "text/css; charset=utf-8"]],
  ["/network.js", ["network.js", "text/javascript; charset=utf-8"]],
]);
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
};

function send(response, status, content, type, more = {}) {
  response.writeHead(status, { ...headers, "Content-Type": type, ...more });
  response.end(content);
}
function json(response, value, status = 200) {
  send(response, status, JSON.stringify(value), "application/json; charset=utf-8");
}
function download(response, name, markdown) {
  send(response, 200, markdown, "text/markdown; charset=utf-8", {
    "Content-Disposition": 'attachment; filename="' + name + '"',
  });
}

async function body(request) {
  if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
    throw new RequestError("Send JSON for this request.", 415);
  }
  const limit = 230_000;
  if (Number(request.headers["content-length"]) > limit) throw new RequestError("Request is too large.", 413);
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new RequestError("Request is too large.", 413);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RequestError("Invalid JSON request.");
  }
}

export function createServer({
  deckPath = join(root, "shadow-brain.md"),
  brainPath = join(root, "brain.md"),
  readingsPath = join(dirname(brainPath), "readings.md"),
  dataDir = resolve(process.env.BRAIN_DATA_DIR ?? join(root, "data")),
  clock = () => new Date(),
} = {}) {
  const readings = createReadingStore({ readingsPath, brainPath });
  const reviewer = createReviewer({ deckPath, brainPath, dataDir, clock, readingInbox: readings.inbox });
  const server = httpServer(async (request, response) => {
    try {
      const port = request.socket.localPort;
      const allowedHosts = new Set([localhost + ":" + port, "localhost:" + port]);
      const host = request.headers.host;
      if (!allowedHosts.has(host)) throw new RequestError("Only the local app can access this server.", 403);
      const href = new URL(request.url, "http://" + host);
      if (href.host !== host) throw new RequestError("Invalid request URL.", 400);
      const path = href.pathname;
      const method = request.method;
      if (method === "POST" && request.headers.origin !== "http://" + host) {
        throw new RequestError("This action requires the local app's origin.", 403);
      }
      if (method === "GET" && files.has(path)) {
        const [filename, mime] = files.get(path);
        return send(response, 200, await readFile(join(root, "public", filename)), mime);
      }
      if (method === "GET" && path === "/api/overview") return json(response, reviewer.overview());
      if (method === "GET" && path === "/api/insights") {
        const period = href.searchParams.get("period") ?? "30";
        if (!["30", "90", "all"].includes(period)) throw new RequestError("Choose 30 days, 90 days, or all time.");
        return json(response, reviewer.insights(period));
      }
      if (method === "GET" && path === "/api/library") {
        const sources = readings.cardSources();
        const { cards } = reviewer.library();
        return json(response, { cards: cards.map(card => ({ ...card, readings: sources.get(card.source) ?? [] })) });
      }
      if (method === "GET" && path === "/api/readings") return json(response, readings.list());
      if (method === "GET" && path === "/api/readings/inbox") {
        return download(response, "reading-inbox.md", readingInboxMarkdown(readings.inbox()));
      }
      if (method === "POST" && path === "/api/readings") return json(response, readings.add(await body(request)), 201);
      const reading = path.match(/^\/api\/readings\/([a-z0-9][a-z0-9-]{0,99})$/);
      if (method === "POST" && reading) return json(response, readings.update(reading[1], await body(request)));
      const note = path.match(/^\/api\/notes\/([a-z0-9_-]{1,180})$/);
      if (method === "GET" && note) return json(response, readings.note(note[1]));
      if (method === "GET" && path === "/api/context") return download(response, "memory-context.md", reviewer.context());
      if (method === "POST" && path === "/api/session/start") {
        return json(response, reviewer.start((await body(request)).mode));
      }
      const session = path.match(/^\/api\/session\/([0-9a-f-]{36})(?:\/(action|export|edits|grades))?$/);
      if (session) {
        const [, id, operation] = session;
        if (method === "GET" && !operation) return json(response, reviewer.session(id));
        if (method === "GET" && (operation === "export" || operation === "edits")) {
          const editsOnly = operation === "edits";
          return download(response, "memory-" + id + (editsOnly ? "-edits.md" : ".md"),
            reviewer.export(id, editsOnly));
        }
        if (method === "POST" && operation === "action") return json(response, reviewer.act(id, await body(request)));
        if (method === "POST" && operation === "grades") {
          return json(response, reviewer.grades(id, (await body(request)).markdown));
        }
      }
      const resume = path.match(/^\/api\/cards\/([a-z0-9-]+)\/resume$/);
      if (method === "POST" && resume) {
        await body(request);
        return json(response, reviewer.resume(resume[1]));
      }
      throw new RequestError("Not found.", 404);
    } catch (error) {
      if (error instanceof RequestError) return json(response, { error: error.message }, error.status);
      console.error(error);
      return json(response, { error: "The local app could not complete this request. Check its terminal for details." }, 500);
    }
  });
  const ticker = setInterval(() => {
    try { reviewer.tick(); }
    catch (error) { console.error("Could not close an expired session:", error.message); }
  }, 15_000);
  ticker.unref();
  server.once("close", () => { clearInterval(ticker); reviewer.close(); });
  return server;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const server = createServer();
  const port = Number(process.env.BRAIN_PORT ?? 4317);
  server.listen(port, localhost, () => {
    console.log("Brain is ready at http://" + localhost + ":" + server.address().port);
  });
}
