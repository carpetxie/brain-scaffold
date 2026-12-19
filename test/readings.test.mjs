import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createReadingStore } from "../lib/readings.mjs";

const fence = String.fromCharCode(96).repeat(3);
const coastNotes = [
  "Waves approaching at an angle can move sand along the coast.",
  "",
  fence + "markdown",
  "## This is example syntax",
  fence,
  "",
  "### Longshore drift",
  "",
  "Sand moves along the shoreline.",
].join("\n");
const brain = [
  "# Brain",
  "",
  "## Coastal processes",
  "",
  coastNotes,
  "",
  "## Open ocean",
  "",
  "These notes belong to a different reading.",
].join("\n");
const article = {
  title: "Coastal processes in practice",
  status: "planned",
  format: "website",
  url: "https://example.test/coast",
  topics: ["geography/coasts"],
  notes: ["coastal-processes"],
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "brain-readings-test-"));
  const paths = { brainPath: join(root, "brain.md"), readingsPath: join(root, "readings.md") };
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(paths.brainPath, brain);
  return { root, paths, store: createReadingStore(paths) };
}

test("website and offline PDF readings retain their fields and status after reopening", async t => {
  const { paths, store } = await fixture(t);
  assert.deepEqual(store.list().items, []);

  const planned = store.add(article);
  assert.equal(planned.status, "planned");
  const pdf = store.add({
    title: "An offline study handout",
    status: "read",
    format: "pdf",
    topics: ["geography/coasts", "geography/fieldwork"],
    notes: ["longshore-drift"],
  });
  assert.equal(pdf.url, "");

  const finished = store.update(planned.id, { ...planned, status: "read" });
  assert.equal(finished.id, planned.id);
  assert.notEqual(finished.version, planned.version);
  assert.deepEqual(createReadingStore(paths).list().items, [finished, pdf]);

  const markdown = await readFile(paths.readingsPath, "utf8");
  assert.match(markdown, /- Status: Read/);
  assert.match(markdown, /- Format: PDF/);
  assert.match(markdown, /\[Coastal processes\]\(brain\.md#coastal-processes\)/);
  assert.match(markdown, /\[Longshore drift\]\(brain\.md#longshore-drift\)/);
});

test("linked notes include subsections and leave fenced headings and sibling sections alone", async t => {
  const { store } = await fixture(t);
  assert.deepEqual(store.list().sections, [
    { anchor: "coastal-processes", title: "Coastal processes", level: 2 },
    { anchor: "longshore-drift", title: "Longshore drift", level: 3 },
    { anchor: "open-ocean", title: "Open ocean", level: 2 },
  ]);
  assert.equal(store.note("coastal-processes").markdown, coastNotes);
  assert.equal(store.note("longshore-drift").markdown, "Sand moves along the shoreline.");
  assert.throws(() => store.note("this-is-example-syntax"), { status: 404 });
});

test("the reading store rejects unsafe URLs, missing anchors, and stale edits without changing the list", async t => {
  const { paths, store } = await fixture(t);
  const planned = store.add(article);
  const latest = store.update(planned.id, {
    ...planned,
    url: "https://example.test/revised-coast",
    topics: ["geography/coasts", "geography/fieldwork"],
    notes: ["longshore-drift"],
  });
  const afterEdit = await readFile(paths.readingsPath, "utf8");

  for (const url of ["javascript:alert(1)", "file:///private/reading.pdf", "https://user:secret@example.test/"]) {
    assert.throws(() => store.add({ ...article, url }), { status: 400 });
  }
  for (const notes of [["missing-section"], ["../brain.md"]]) {
    assert.throws(() => store.add({ ...article, notes }), { status: 400 });
  }
  assert.throws(() => store.add({ ...article, url: latest.url }), { status: 409 });
  assert.throws(() => store.update(planned.id, { ...planned, status: "read" }), { status: 409 });
  assert.deepEqual(store.list().items, [latest]);
  assert.equal(await readFile(paths.readingsPath, "utf8"), afterEdit);
});

test("the local card library exposes reading links only for the card's exact note anchor", async t => {
  const { root, paths, store } = await fixture(t);
  const linked = store.add({ ...article, status: "read" });
  const cards = [
    ["coast-parent", "coastal-processes"],
    ["coast-child", "longshore-drift"],
  ];
  const deckPath = join(root, "shadow-brain.md");
  await writeFile(deckPath, ["# Shadow brain", ...cards.map(([id, source]) => [
    "## " + id,
    "<!-- memory: " + JSON.stringify({
      id, source, kind: "fact", topics: ["geography/coasts"], links: [],
    }) + " -->",
    "### Prompt",
    "What do my notes say?",
    "### Answer",
    "Waves move sediment.",
    "### Rubric",
    "- Movement of sediment.",
  ].join("\n\n"))].join("\n\n"));
  const { createServer } = await import("../server.mjs");
  const server = createServer({ ...paths, deckPath, dataDir: join(root, "data") });
  try {
    const ready = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await ready;
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/api/library");
    assert.equal(response.status, 200);
    const result = await response.json();
    const summaries = Object.fromEntries(result.cards.map(card => [card.id, card.readings]));
    assert.deepEqual(summaries, {
      "coast-parent": [{ id: linked.id, title: linked.title, status: "read" }],
      "coast-child": [],
    });
  } finally {
    if (server.listening) await new Promise(resolve => server.close(resolve));
  }
});
