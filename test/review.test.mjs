import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { dayLength } from "../lib/analytics.mjs";
import { parseDeck } from "../lib/deck.mjs";

const sessionLength = 20 * 60_000;
const startTime = Date.parse("2026-12-14T13:00:00.000Z");
const samples = [
  {
    id: "call-sign",
    kind: "fact",
    prompt: "What is the practice observatory's call sign?",
    answer: "Aster Seven.",
    links: [["related", "night-plan"]],
  },
  {
    id: "night-plan",
    kind: "understanding",
    prompt: "Why check the sky conditions before selecting targets?",
    answer: "Cloud and haze affect which targets can be seen.",
    links: [["applies", "guide-pair"]],
  },
  {
    id: "guide-pair",
    kind: "fact",
    prompt: "How many guide stars are in the practice exercise?",
    answer: "Two guide stars.",
    links: [],
  },
];

function markdownDeck(cards) {
  return ["# Review test", ...cards.map(card => {
    const { id, kind, links, prompt, answer, revision, status } = card;
    const metadata = { id, kind, links, revision, status, source: "astronomy-practice", topics: ["astronomy/observations"] };
    return [
      "## " + id,
      "<!-- memory: " + JSON.stringify(metadata) + " -->",
      "### Prompt",
      prompt,
      "### Answer",
      answer,
      "### Rubric",
      "- Recall " + answer,
    ].join("\n\n");
  })].join("\n\n");
}

async function fixture(t, cards = samples) {
  const { createServer } = await import("../server.mjs");
  const root = await mkdtemp(join(tmpdir(), "brain-review-test-"));
  const deckPath = join(root, "shadow-brain.md");
  const brainPath = join(root, "brain.md");
  const dataDir = join(root, "data");
  await Promise.all([
    writeFile(deckPath, markdownDeck(cards)),
    writeFile(brainPath, "# Brain\n\n## Astronomy practice\n"),
  ]);
  let now = startTime;
  let server;
  let origin;
  async function close() {
    if (server?.listening) await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
  t.after(async () => {
    await close();
    await rm(root, { recursive: true, force: true });
  });
  async function listen() {
    server = createServer({ deckPath, brainPath, dataDir, clock: () => new Date(now) });
    const ready = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await ready;
    origin = "http://127.0.0.1:" + server.address().port;
  }
  await listen();
  async function call(path, body, headers = {}) {
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = request(origin + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          ...(data === undefined ? {} : {
            "content-type": "application/json",
            "content-length": Buffer.byteLength(data),
            origin,
          }),
          ...headers,
        },
      }, res => {
        res.setEncoding("utf8");
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("error", reject);
        res.on("end", () => {
          try {
            const value = res.headers["content-type"]?.includes("application/json") ? JSON.parse(text) : text;
            resolve({ status: res.statusCode, headers: res.headers, value });
          } catch (error) { reject(error); }
        });
      });
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("Local review request timed out: " + path)));
      req.end(data);
    });
  }
  async function ok(path, body) {
    const result = await call(path, body);
    assert.ok(result.status >= 200 && result.status < 300, JSON.stringify(result));
    return result.value;
  }
  const start = mode => ok("/api/session/start", { mode });
  const get = id => ok("/api/session/" + id);
  const actionBody = (state, action, fields = {}) => {
    const actor = action === "end" || action === "undo" ? null : state.next;
    return {
      action,
      ...(actor && { cardId: actor.id, revision: actor.revision, presentationId: actor.presentationId }),
      ...fields,
    };
  };
  const act = (state, action, fields) =>
    ok("/api/session/" + state.session.id + "/action", actionBody(state, action, fields));
  return {
    dataDir, call, ok, start, get, act, actionBody,
    updateDeck: nextCards => writeFile(deckPath, markdownDeck(nextCards)),
    advanceClock: ms => { now += ms; },
    restart: async () => { await close(); await listen(); },
  };
}

function assertClientError(result) {
  assert.ok(result.status >= 400 && result.status < 500, JSON.stringify(result));
  assert.equal(typeof result.value.error, "string");
}

function exercise(cardId) {
  return samples.find(sample => sample.id === cardId);
}

test("shadow Markdown rejects broken targets, duplicate IDs and prerequisite cycles", () => {
  const source = "# Brain\n\n## Astronomy practice\n";
  assert.equal(parseDeck(markdownDeck(samples), source).size, 3);
  assert.throws(
    () => parseDeck(markdownDeck([{ ...samples[0], links: [["applies", "missing-target"]] }]), source),
    /Unknown link/,
  );
  assert.throws(
    () => parseDeck(markdownDeck([...samples, { ...samples[0], links: [] }]), source),
    /duplicate card ID/,
  );
  const cycle = [
    { ...samples[0], links: [["requires", samples[1].id]] },
    { ...samples[1], links: [["requires", samples[0].id]] },
  ];
  assert.throws(() => parseDeck(markdownDeck(cycle), source), /Prerequisite cycle/);
});

test("self-grading, edits, stale presentations, undo and restart preserve the review queue", async t => {
  const api = await fixture(t);
  const overview = await api.ok("/api/overview");
  assert.equal(overview.totalCards, 3);
  assert.equal(overview.activeSession, null);
  const library = await api.ok("/api/library");
  const libraryCard = library.cards.find(card => card.id === "call-sign");
  assert.deepEqual(libraryCard.links, [["related", "night-plan"]]);
  assert.equal(libraryCard.suspended, false);

  let state = await api.start("self");
  const sessionId = state.session.id;
  const actionPath = "/api/session/" + sessionId + "/action";
  const first = state.next;
  const initial = exercise(first.id);
  assert.equal(state.session.mode, "self");
  assert.equal(Date.parse(state.session.endsAt) - Date.parse(state.session.startedAt), sessionLength);
  assert.equal(first.prompt, initial.prompt);
  assert.ok(first.answer == null);
  assert.ok((await api.get(sessionId)).next.answer == null);
  assertClientError(await api.call(actionPath, api.actionBody(state, "rate", { rating: 1 })));
  assertClientError(await api.call(actionPath, api.actionBody(state, "reveal", { presentationId: "stale-presentation" })));

  state = await api.act(state, "reveal");
  assert.equal(state.next.answer, initial.answer);
  assert.equal(state.next.rubric.length, 1);
  state = await api.act(state, "edit", { text: "Clarify the observation scenario." });
  assert.equal(state.session.edits, 1);
  const oldRating = api.actionBody(state, "rate", { rating: 1 });
  state = await api.act(state, "rate", { rating: 1 });
  assert.equal(state.session.graded, 1);
  assertClientError(await api.call(actionPath, oldRating));
  assert.equal((await api.get(sessionId)).session.graded, 1);

  state = await api.act(state, "undo");
  assert.equal(state.session.graded, 0);
  assert.equal(state.next.id, first.id);
  if (state.next.answer == null) state = await api.act(state, "reveal");
  state = await api.act(state, "rate", { rating: 1 });
  const skipped = state.next.id;
  state = await api.act(state, "skip");
  const suspended = state.next.id;
  state = await api.act(state, "suspend");
  assert.equal(state.next, null);
  state = await api.act(state, "end");
  assert.ok(state.session.endedAt);
  assert.equal(typeof state.session.id, "string");
  assert.match(await api.ok("/api/session/" + sessionId + "/edits"), /Clarify the observation scenario/);
  assert.match(await api.ok("/api/session/" + sessionId + "/export"), /Clarify the observation scenario/);

  await api.restart();
  const restored = await api.ok("/api/overview");
  assert.equal(restored.stats.reviews, 1);
  assert.equal(restored.activeSession, null);
  assert.ok(restored.pastSessions.some(session => session.id === sessionId));
  assert.equal((await api.ok("/api/library")).cards.find(card => card.id === suspended).suspended, true);

  const nextSession = await api.start("self");
  assert.equal(nextSession.next, null);
  await api.ok("/api/cards/" + suspended + "/resume", {});
  const resumed = await api.get(nextSession.session.id);
  assert.equal(resumed.next.id, suspended);
  assert.notEqual(resumed.next.id, skipped);
  assert.equal((await api.ok("/api/overview")).stats.reviews, 1);
});

test("AI review exports committed responses and applies a complete grade import atomically", async t => {
  const api = await fixture(t, samples.slice(0, 2).map(card => ({ ...card, links: [] })));
  let state = await api.start("ai");
  const sessionId = state.session.id;
  const sessionPath = "/api/session/" + sessionId;
  const replies = [];
  for (const response of ["I recalled the first detail.", "I explained my reasoning on the second."]) {
    assert.ok(state.next.answer == null);
    const { id: cardId, revision } = state.next;
    replies.push({ cardId, revision, response });
    state = await api.act(state, "reveal", { response });
    assert.equal(state.next.answer, exercise(cardId).answer);
    state = await api.act(state, "advance");
  }
  state = await api.act(state, "end");
  assert.equal(state.session.answers, 2);
  assert.equal(state.session.graded, 0);
  const worksheet = await api.call(sessionPath + "/export");
  assert.equal(worksheet.status, 200);
  assert.match(worksheet.headers["content-disposition"], /attachment.*\.md/);
  for (const { cardId, response } of replies) {
    assert.ok(worksheet.value.includes(exercise(cardId).prompt));
    assert.ok(worksheet.value.includes(exercise(cardId).answer));
    assert.ok(worksheet.value.includes(response));
  }
  const files = await readdir(api.dataDir, { recursive: true });
  assert.ok(files.some(path => path.endsWith(".md")), "Ending creates a durable Markdown export");
  assertClientError(await api.call(sessionPath + "/grades", { markdown: "malformed" }));

  const grades = replies.map(({ cardId, revision }, i) => ({
    cardId, revision, rating: i === 0 ? 1 : 0, feedback: "Remember the conditions.",
  }));
  const fence = "\u0060".repeat(3);
  const gradeBody = entries => ({
    markdown: [
      fence + "memory-grades",
      JSON.stringify({ sessionId, summary: "Explain the causal link more clearly.", grades: entries }),
      fence,
    ].join("\n"),
  });
  assertClientError(await api.call(sessionPath + "/grades", gradeBody(grades.slice(0, 1))));
  assertClientError(await api.call(sessionPath + "/grades", gradeBody([grades[0], { ...grades[1], rating: 9 }])));
  assert.equal((await api.get(sessionId)).session.graded, 0);
  assert.equal((await api.ok("/api/overview")).stats.reviews, 0);
  state = await api.ok(sessionPath + "/grades", gradeBody(grades));
  assert.equal(state.session.graded, 2);
  assert.equal(state.session.feedback, "Explain the causal link more clearly.");
  assert.match(await api.ok(sessionPath + "/export"), /Remember the conditions/);
  const after = await api.ok("/api/overview");
  assert.equal(after.stats.reviews, 2);
  assert.equal(after.stats.byKind.reduce((n, group) => n + group.successful, 0), 1);
  assert.ok((await api.ok("/api/context")).length > 50);
  await api.restart();
  assert.equal((await api.get(sessionId)).session.graded, 2);
});

test("grading keyword preferences survive restart and leave previous attempts unchanged", async t => {
  const card = { ...samples[0], links: [], answer: "**Aster** `Seven`." };
  const api = await fixture(t, [card]);
  let state = await api.start("self");
  const path = "/api/session/" + state.session.id + "/action";
  assert.equal(state.next.keywords, undefined);
  assert.equal(state.next.attemptKeywords, undefined);
  assertClientError(await api.call(path, api.actionBody(state, "keywords", { keywords: ["Aster"] })));

  state = await api.act(state, "reveal");
  const stale = api.actionBody(state, "keywords", { keywords: ["Aster"], presentationId: "stale" });
  assertClientError(await api.call(path, stale));
  const invalidPhrases = [
    ["missing"],
    ["Aster", "aster"],
    ["Aster", "Seven", "Recall", "Aster Seven", "Recall Aster"],
    ["x".repeat(61)],
  ];
  for (const keywords of invalidPhrases) {
    assertClientError(await api.call(path, api.actionBody(state, "keywords", { keywords })));
  }
  state = await api.act(state, "keywords", { keywords: [" Recall   ASTER ", "Aster   Seven"] });
  assert.deepEqual(state.next.keywords, ["Recall ASTER", "Aster Seven"]);
  assert.deepEqual(state.next.attemptKeywords, []);
  state = await api.act(state, "rate", { rating: 1 });
  state = await api.act(state, "undo");
  state = await api.act(state, "reveal");
  assert.deepEqual(state.next.attemptKeywords, ["Recall ASTER", "Aster Seven"]);
  await api.act(state, "end");

  await api.restart();
  api.advanceClock(2 * dayLength);
  state = await api.start("ai");
  const sessionId = state.session.id;
  const sessionPath = "/api/session/" + sessionId;
  state = await api.act(state, "reveal", { response: "Aster Seven." });
  assert.deepEqual(state.next.keywords, ["Recall ASTER", "Aster Seven"]);
  state = await api.act(state, "keywords", { keywords: [] });
  assert.deepEqual(state.next.keywords, []);
  assert.deepEqual(state.next.attemptKeywords, ["Recall ASTER", "Aster Seven"]);

  await api.restart();
  state = await api.get(state.session.id);
  assert.deepEqual(state.next.keywords, []);
  assert.deepEqual(state.next.attemptKeywords, ["Recall ASTER", "Aster Seven"]);
  state = await api.act(state, "keywords", { keywords: ["Seven"] });
  await api.act(state, "end");
  const exported = await api.ok(sessionPath + "/export");
  assert.match(exported, /\*\*Grading keywords for this attempt\*\*\n\n- Recall ASTER\n- Aster Seven/);
  assert.doesNotMatch(exported, /\n- Seven\n/);
  assert.match(exported, /targeted questions/);

  await api.updateDeck([{ ...card, revision: 2 }]);
  state = await api.act(await api.start("self"), "reveal");
  assert.equal(state.next.revision, 2);
  assert.deepEqual(state.next.keywords, []);
  assert.deepEqual(state.next.attemptKeywords, []);
  const grades = [{ cardId: card.id, revision: 1, rating: 0, feedback: "Clarified in chat." }];
  const markdown = ["```memory-grades", JSON.stringify({ sessionId, grades }), "```"].join("\n");
  const graded = await api.ok(sessionPath + "/grades", { markdown });
  assert.equal(graded.session.graded, 1);
  assert.match(await api.ok(sessionPath + "/export"), /- Recall ASTER\n- Aster Seven[\s\S]+Clarified in chat/);
});

test("expired review sessions close, and foreign origins and hosts cannot mutate state", async t => {
  const api = await fixture(t);
  assertClientError(await api.call("/api/session/start", { mode: "self" }, { origin: "https://foreign.invalid" }));
  assertClientError(await api.call("/api/session/start", { mode: "self" }, { host: "foreign.invalid" }));
  assert.equal((await api.ok("/api/overview")).activeSession, null);

  const old = await api.start("self");
  api.advanceClock(sessionLength);
  const expired = await api.get(old.session.id);
  assert.ok(expired.session.endedAt);
  assert.equal(expired.next, null);
  assertClientError(await api.call(
    "/api/session/" + old.session.id + "/action",
    api.actionBody(old, "reveal"),
  ));
  const next = await api.start("ai");
  assert.notEqual(next.session.id, old.session.id);
  assert.equal(next.session.mode, "ai");
  const legacyEnd = new Date(Date.parse(next.session.startedAt) + 30 * 60_000).toISOString();
  const db = new DatabaseSync(join(api.dataDir, "review.sqlite"));
  db.prepare("UPDATE sessions SET ends_at = ? WHERE id = ?").run(legacyEnd, next.session.id);
  db.close();
  await api.restart();
  api.advanceClock(sessionLength + 60_000);
  const continuing = await api.get(next.session.id);
  assert.equal(continuing.session.endedAt, null);
  assert.equal(continuing.session.endsAt, legacyEnd);
});

test("skip today expires at the next Shanghai calendar day", async t => {
  const api = await fixture(t, [{ ...samples[0], links: [] }]);
  const first = await api.start("self");
  await api.act(await api.act(first, "skip"), "end");
  const laterToday = await api.start("self");
  assert.equal(laterToday.next, null);
  await api.act(laterToday, "end");
  api.advanceClock(3 * 60 * 60 * 1000);
  const tomorrow = await api.start("self");
  assert.equal(tomorrow.next.id, first.next.id);
});

test("a due repeat records its elapsed gap, and a changed revision starts fresh", async t => {
  const card = { ...samples[0], links: [] };
  const api = await fixture(t, [card]);
  let session = await api.start("self");
  session = await api.act(await api.act(session, "reveal"), "rate", { rating: 1 });
  assert.equal(session.next, null);

  api.advanceClock(12 * 60_000);
  session = await api.get(session.session.id);
  assert.equal(session.next, null);
  await api.act(session, "end");
  api.advanceClock(3 * dayLength - 12 * 60_000);
  session = await api.start("self");
  assert.equal(session.next.id, card.id);
  assert.equal(session.next.queue, "due");
  session = await api.act(await api.act(session, "reveal"), "rate", { rating: 1 });
  assert.equal(session.session.graded, 1);
  const fact = (await api.ok("/api/overview")).stats.byKind.find(group => group.kind === "fact");
  const spacing = fact.intervals.find(interval => interval.label === "3–7 days");
  assert.equal(spacing.recalled, 1);
  assert.equal(spacing.count, 1);
  assert.ok(spacing.predicted > 0 && spacing.predicted < 1);
  await api.act(session, "end");

  const insights = await api.ok("/api/insights?period=90");
  assert.equal(insights.period, "90");
  assert.equal(insights.workload.reviews, 2);
  assert.equal(insights.calibration.count, 1);
  assert.equal(insights.activity.length, 90);
  assertClientError(await api.call("/api/insights?period=17"));

  await api.updateDeck([{ ...card, revision: 2, answer: "Aster Eight." }]);
  session = await api.start("self");
  assert.equal(session.next.revision, 2);
  const context = await api.ok("/api/context");
  assert.match(context, /astronomy\/observations \(1\)/);
  assert.doesNotMatch(context, /Last grade/);
  assert.equal((await api.ok("/api/overview")).stats.reviews, 2);
});

test("yesterday's ungraded source prompts defer a merged card while unseen cards get introduced", async t => {
  const original = { ...samples[0], links: [] };
  const api = await fixture(t, [original]);
  let state = await api.start("ai");
  state = await api.act(state, "reveal", { response: "Aster Seven." });
  const saved = await api.act(state, "end");

  const merged = { ...samples[1], links: [] };
  const novel = { ...samples[2], links: [] };
  const locked = { ...novel, id: "needs-lesson", links: [["requires", novel.id]] };
  await api.updateDeck([merged, novel, locked, { ...original, status: "reference", links: [["related", merged.id]] }]);
  api.advanceClock(dayLength);
  const { stats } = await api.ok("/api/overview");
  assert.equal(stats.newCards, 1);
  assert.equal(stats.waiting, 1);
  assert.equal(stats.locked, 1);
  assert.equal(stats.pending, 1);
  assert.equal(stats.reviews, 0);
  state = await api.start("self");
  assert.equal(state.next.id, novel.id);
  assert.equal(state.next.queue, "new");
  state = await api.act(state, "reveal");
  await api.act(state, "end");

  await api.restart();
  api.advanceClock(dayLength);
  state = await api.start("self");
  assert.equal(state.next.id, merged.id);
  assert.equal(state.next.queue, "familiar");
  assert.equal((await api.get(saved.session.id)).session.graded, 0);
});

test("due reviews leave space for new cards in the same session", async t => {
  const older = Array.from({ length: 4 }, (_, index) => ({ ...samples[0], id: "old-" + index, links: [] }));
  const api = await fixture(t, older);
  let state = await api.start("self");
  for (const card of older) {
    assert.equal(state.next.id, card.id);
    state = await api.act(await api.act(state, "reveal"), "rate", { rating: -1 });
  }
  await api.act(state, "end");
  api.advanceClock(2 * dayLength);
  const newCards = samples.slice(1).map(card => ({ ...card, links: [] }));
  await api.updateDeck([...older, ...newCards]);
  state = await api.start("self");
  for (const queue of ["new", "due", "due", "due", "new"]) {
    assert.equal(state.next.queue, queue);
    state = await api.act(await api.act(state, "reveal"), "rate", { rating: 1 });
  }
});
