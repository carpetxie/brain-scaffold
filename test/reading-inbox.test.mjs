import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const rootNote = "# Brain\n\n## Shorelines\n\nWaves can move sand.\n";
const starterDeck = [
  "# Shadow brain", "## Shorelines", '<!-- memory: {"id":"shorelines","source":"shorelines","kind":"fact","topics":["geography/coasts"],"links":[]} -->',
  "### Prompt", "What can waves move?", "### Answer", "Sand.", "### Rubric", "- Sand.",
].join("\n\n");

async function fixture(t) {
  const { createServer } = await import("../server.mjs");
  const root = await mkdtemp(join(tmpdir(), "brain-reading-inbox-"));
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const brainPath = join(root, "brain.md");
  const readingsPath = join(root, "readings.md");
  const deckPath = join(root, "shadow-brain.md");
  const dataDir = join(root, "data");
  await Promise.all([writeFile(brainPath, rootNote), writeFile(deckPath, starterDeck)]);
  server = createServer({ brainPath, readingsPath, deckPath, dataDir,
    clock: () => new Date("2026-12-14T05:00:00.000Z") });
  const ready = once(server, "listening");
  server.listen(0, "127.0.0.1");
  await ready;
  const origin = "http://127.0.0.1:" + server.address().port;

  async function send(path, body, extraHeaders = {}) {
    const options = body === undefined ? {} : {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json", origin, ...extraHeaders },
    };
    return fetch(origin + path, options);
  }

  async function ok(path, body, status = 200) {
    const response = await send(path, body);
    assert.equal(response.status, status, path + ": " + await response.clone().text());
    return response.headers.get("content-type")?.startsWith("application/json")
      ? response.json() : response.text();
  }

  return { origin, send, ok, brainPath, readingsPath, dataDir };
}

function statusWithHost(origin, host) {
  return new Promise((resolve, reject) => {
    const req = request(origin + "/api/readings/inbox", { headers: { host } }, response => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
      response.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

test("URL-only capture derives safe defaults and persists pending tags locally", async t => {
  const { ok, send, origin, readingsPath, brainPath } = await fixture(t);
  const url = "https://papers.example.test/pdf/sand-and-waves";

  assert.equal((await send("/api/readings", { url }, { origin: "https://other.example.test" })).status, 403);
  assert.equal(await statusWithHost(origin, "other.example.test"), 403);
  assert.equal((await send("/api/readings", { url: "javascript:alert(1)" })).status, 400);
  assert.deepEqual((await ok("/api/readings")).items, []);

  const captured = await ok("/api/readings", { url }, 201);
  assert.ok(captured.title.trim());
  assert.equal(captured.status, "planned");
  assert.equal(captured.format, "pdf");
  assert.equal(captured.url, url);
  assert.equal(captured.needsTags, true);
  assert.equal(captured.titleFromUrl, true);
  assert.deepEqual(captured.topics, []);
  assert.deepEqual(captured.notes, []);
  assert.deepEqual((await ok("/api/readings")).items, [captured]);
  const markdown = await readFile(readingsPath, "utf8");
  assert.ok(markdown.includes(captured.id));
  assert.match(markdown, /- Tagging: Pending/);
  assert.match(markdown, /- Title source: URL/);
  assert.equal(await readFile(brainPath, "utf8"), rootNote);

  const bare = await ok("/api/readings", { url: "notes.example.test/article" }, 201);
  assert.equal(bare.url, "https://notes.example.test/article");
  const detected = await ok("/api/readings/" + bare.id, {
    version: bare.version, url: "notes.example.test/report.pdf", format: null,
  });
  assert.equal(detected.format, "pdf");
  assert.equal(detected.needsTags, true);
});

test("session and inbox downloads keep outstanding readings queued until tags are applied", async t => {
  const { ok, send, dataDir, readingsPath } = await fixture(t);
  const pending = await ok("/api/readings", {
    url: "https://notes.example.test/coastal-processes",
    title: "A title the reader supplied",
    notes: ["shorelines"],
  }, 201);
  const complete = await ok("/api/readings", {
    title: "Already classified", url: "https://notes.example.test/already-classified", topics: ["geography/coasts"],
  }, 201);
  assert.equal(pending.titleFromUrl, false);
  assert.equal(pending.needsTags, true);
  assert.equal(complete.needsTags, false);

  const path = "/api/readings/" + pending.id;
  const markedRead = await ok(path, { version: pending.version, status: "read" });
  assert.equal(markedRead.needsTags, true);
  assert.equal(markedRead.status, "read");
  const { session } = await ok("/api/session/start", { mode: "self" });
  const sessionPath = "/api/session/" + session.id;
  await ok(sessionPath + "/action", { action: "end" });

  const inboxResponse = await send("/api/readings/inbox");
  assert.equal(inboxResponse.status, 200);
  assert.match(inboxResponse.headers.get("content-type"), /^text\/markdown\b/);
  assert.match(inboxResponse.headers.get("content-disposition"), /attachment/);
  const handoffs = await Promise.all([
    inboxResponse.text(),
    ok(sessionPath + "/export"),
    ok(sessionPath + "/edits"),
    readFile(join(dataDir, "sessions", session.id + ".md"), "utf8"),
    readFile(join(dataDir, "sessions", session.id + "-edits.md"), "utf8"),
  ]);
  for (const markdown of handoffs) {
    assert.match(markdown, /^## Reading inbox\b/m);
    assert.ok(markdown.includes(pending.id));
    assert.ok(markdown.includes(pending.url));
    assert.ok(!markdown.includes(complete.url));
  }
  assert.equal(await ok(sessionPath + "/export"), handoffs[1]);
  assert.equal((await ok("/api/readings")).items.find(item => item.id === pending.id).needsTags, true);

  assert.equal((await send(path, { version: pending.version, topics: ["geography/coasts"] })).status, 409);
  const enriched = await ok(path, { version: markedRead.version, topics: ["geography/coasts"] });
  assert.equal(enriched.id, pending.id);
  assert.equal(enriched.needsTags, false);
  assert.equal(enriched.title, pending.title);
  assert.equal(enriched.url, pending.url);
  assert.equal(enriched.format, pending.format);
  assert.equal(enriched.status, "read");
  assert.deepEqual(enriched.notes, pending.notes);
  assert.deepEqual(enriched.topics, ["geography/coasts"]);
  assert.doesNotMatch(await readFile(readingsPath, "utf8"), /- Tagging: Pending/);
  for (const download of ["/api/readings/inbox", sessionPath + "/export", sessionPath + "/edits"]) {
    assert.ok(!(await ok(download)).includes(pending.url));
  }
});
