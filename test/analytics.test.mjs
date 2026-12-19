import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { buildInsights, dayLength } from "../lib/analytics.mjs";
import { createReviewer } from "../lib/reviewer.mjs";
import { rateCard, recallForecast, schedulingProfile } from "../lib/scheduler.mjs";

const asOf = "2026-12-14T02:00:00.000Z";
const card = (id, fields = {}) => ({ id, title: id, revision: 1, status: "active", kind: "fact", ...fields });

function insights({ reviews = [], cards = [], sessions = [], period = "30", newCards = [], ...state } = {}) {
  return buildInsights({
    asOf, period, sessions,
    queue: { new: newCards, familiar: [], waiting: 0, locked: 0 },
    deck: new Map(cards.map(entry => [entry.id, entry])),
    state: { latest: new Map(), skipped: new Map(), suspended: new Set(), pending: new Map(), reviews, ...state },
  });
}

const closeTo = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-10,
  `expected ${actual} to be close to ${expected}`);

test("analytics represents an unused deck without inventing recall or forecasts", () => {
  const fresh = card("new");
  const report = insights({ cards: [fresh], newCards: [fresh] });
  assert.equal(report.workload.activeCards, 1);
  assert.equal(report.workload.studiedCards, 0);
  assert.equal(report.workload.medianResponseSeconds, null);
  assert.equal(report.schedule.medianStabilityDays, null);
  assert.equal(report.schedule.newCards, 1);
  assert.equal(report.calibration.count, 0);
  assert.equal(report.calibration.brier, null);
  assert.equal(report.calibration.bias, null);
  assert.ok(report.calibration.bins.every(bin => bin.count === 0 && bin.observed === null && bin.predicted === null));
  assert.equal(report.activity.length, 30);
  assert.deepEqual(report.activity[0], { day: "2026-11-15", answers: 0, reviews: 0, minutes: 0 });
  assert.equal(report.activity.at(-1).day, "2026-12-14");
  assert.equal(insights({ period: "all" }).activity.length, 1);
});

test("spaced forecasts score core retrieval, complete recall remains separate, and legacy prompts stay unknown", () => {
  const at = "2026-12-14T01:23:00.000Z";
  function review({ key = "alpha:1", kind = "fact", seconds, ...rest }) {
    return { key, kind, at, ...rest,
      shownAt: seconds === undefined ? undefined : new Date(Date.parse(at) - seconds * 1000).toISOString() };
  }
  const reviews = [
    review({ rating: 1, intervalDays: null, predicted: null, seconds: 8 }),
    review({ rating: -1, intervalDays: 2, predicted: 0.8, linked: true, seconds: 12 }),
    review({ rating: 0, intervalDays: 7, predicted: 0.6, linked: true, seconds: 20 }),
    review({ key: "beta:1", kind: "understanding", rating: 1, intervalDays: 10, predicted: 0.9, linked: false, seconds: 30 }),
    review({ key: "beta:1", kind: "understanding", rating: 0, intervalDays: 0.8, predicted: 0.99, linked: false }),
    review({ key: "beta:1", kind: "understanding", rating: 1, intervalDays: 4, predicted: 1.5 }),
  ];
  const report = insights({ reviews, cards: [card("alpha"), card("beta", { kind: "understanding" })] });
  assert.equal(report.workload.reviews, 6);
  assert.equal(report.workload.retrieved, 5);
  assert.equal(report.workload.fullRecall, 3);
  assert.equal(report.workload.lapses, 1);
  assert.equal(report.workload.responseSamples, 4);
  assert.equal(report.workload.medianResponseSeconds, 16);
  assert.equal(report.calibration.count, 3);
  closeTo(report.calibration.brier, 0.27);
  closeTo(report.calibration.bias, -0.1);
  assert.deepEqual(report.calibration.bins.map(({ count }) => count), [0, 1, 0, 1, 1]);
  assert.equal(report.calibration.byKind.find(entry => entry.kind === "understanding").count, 1);
  const factBands = report.kinds.find(entry => entry.kind === "fact").intervals;
  assert.equal(factBands.find(entry => entry.label === "7–21 days").retrieved, 1);
  assert.equal(factBands.find(entry => entry.label === "7–21 days").fullRecall, 0);
  assert.deepEqual(report.trouble, [{ id: "alpha", title: "alpha", kind: "fact", count: 2,
    misses: 1, partial: 1, medianResponseSeconds: 16 }]);
  assert.deepEqual(report.linked.map(({ count }) => count), [2, 2, 2]);
});

test("Shanghai days include the window's first midnight and split session time without double counting", () => {
  const first = "2026-11-14T16:00:00.000Z";
  const reviews = ["2026-11-14T15:59:59.999Z", first, asOf, "2026-12-14T02:00:00.001Z"]
    .map(at => ({ at, rating: 1, kind: "fact" }));
  const cards = ["due", "late", "new", "skipped", "pending", "suspended", "future", "reference"]
    .map(id => card(id, id === "reference" ? { status: "reference" } : {}));
  const sessions = [
    { startedAt: "2026-11-14T15:50:00.000Z", endedAt: "2026-11-14T16:12:00.000Z" },
    { startedAt: "2026-12-13T15:50:00.000Z", endedAt: "2026-12-13T16:05:00.000Z" },
    { startedAt: "2026-12-14T01:55:00.000Z", endsAt: "2026-12-14T02:25:00.000Z" },
  ];
  const latest = new Map([
    ["due:1", { schedule: { stability: 5, due: "2026-12-14T09:00:00.000Z" } }],
    ["late:1", { schedule: { stability: 11, due: "2026-12-13T15:59:59.999Z" } }],
    ["future:1", { schedule: { stability: 3, due: "2026-12-14T16:00:00.000Z" } }],
  ]);
  const report = insights({ reviews, cards, sessions, latest, newCards: [cards[2]],
    skipped: new Map([["skipped:1", "2026-12-14"]]),
    pending: new Map([["pending:1", "2026-12-13T16:02:00.000Z"]]), suspended: new Set(["suspended"]) });
  assert.equal(report.workload.answers, 3);
  assert.equal(report.workload.reviews, 2);
  assert.equal(report.workload.sessionMinutes, 32);
  assert.deepEqual(report.activity[0], { day: "2026-11-15", answers: 1, reviews: 1, minutes: 12 });
  assert.deepEqual(report.activity.at(-2), { day: "2026-12-13", answers: 0, reviews: 0, minutes: 10 });
  assert.deepEqual(report.activity.at(-1), { day: "2026-12-14", answers: 2, reviews: 1, minutes: 10 });
  assert.equal(report.workload.activeCards, 6);
  assert.equal(report.workload.studiedCards, 3);
  assert.equal(report.workload.pending, 1);
  assert.deepEqual(report.schedule, { dueToday: 1, overdue: 1, newCards: 1, familiar: 0, waiting: 0,
    locked: 0, suspended: 1, medianStabilityDays: 5 });
});

test("real forecasts, tags, and linkage survive restart and delayed assistant grading", async t => {
  const root = await mkdtemp(join(tmpdir(), "brain-insights-test-"));
  const deckPath = join(root, "shadow-brain.md");
  const brainPath = join(root, "brain.md");
  await Promise.all([
    writeFile(brainPath, "# Brain\n\n## Astronomy practice\n"),
    writeFile(deckPath, ["# Review test", "## Observatory", "<!-- memory: " + JSON.stringify({
      id: "observatory", kind: "fact", source: "astronomy-practice", topics: ["astronomy/observations"],
    }) + " -->", "### Prompt", "What is the observatory named?", "### Answer", "Aster Seven.",
    "### Rubric", "- Aster Seven."].join("\n\n")),
  ]);
  let now = Date.parse("2026-12-10T02:00:00.000Z");
  const connect = () => createReviewer({ deckPath, brainPath, dataDir: root, clock: () => new Date(now) });
  let reviewer = connect();
  t.after(async () => { reviewer?.close(); await rm(root, { recursive: true, force: true }); });
  const act = (page, action, detail = {}) => reviewer.act(page.session.id, {
    action, cardId: page.next?.id, revision: page.next?.revision, presentationId: page.next?.presentationId, ...detail,
  });
  let self = reviewer.start("self");
  now += 10_000;
  self = act(self, "reveal");
  self = act(self, "rate", { rating: 1 });
  act(self, "end");
  now += 3 * dayLength;
  let ai = reviewer.start("ai");
  now += 20_000;
  ai = act(ai, "reveal", { response: "Aster Seven." });
  act(ai, "end");
  const before = reviewer.insights();
  assert.equal(before.workload.pending, 1);
  assert.equal(before.workload.answers, 2);
  assert.equal(before.workload.reviews, 1);
  assert.equal(before.activity.at(-1).answers, 1);
  assert.equal(before.activity.at(-1).reviews, 0);
  assert.equal(before.calibration.count, 0);
  reviewer.close();
  reviewer = null;

  const db = new DatabaseSync(join(root, "review.sqlite"));
  let prediction;
  try {
    const answer = JSON.parse(db.prepare("SELECT data FROM events WHERE type = 'answer'").get().data);
    prediction = answer.forecast.predicted;
    assert.ok(prediction > 0 && prediction < 1);
    assert.equal(answer.forecast.intervalDays > 3, true);
    assert.deepEqual(answer.card.topics, ["astronomy/observations"]);
    assert.equal(answer.linked, false);
    // Simulate a durable review saved before linkage metadata was introduced.
    db.prepare("UPDATE events SET data = json_remove(data, '$.linked', '$.card.topics') WHERE type = 'review'").run();
  } finally {
    db.close();
  }

  now += 2 * dayLength;
  reviewer = connect();
  const sessionId = ai.session.id;
  const fence = String.fromCharCode(96).repeat(3);
  reviewer.grades(sessionId, fence + "memory-grades\n" + JSON.stringify({
    sessionId, grades: [{ cardId: "observatory", revision: 1, rating: 0 }],
  }) + "\n" + fence);
  const report = reviewer.insights();
  assert.equal(report.workload.pending, 0);
  assert.equal(report.workload.answers, 2);
  assert.equal(report.workload.reviews, 2);
  assert.equal(report.workload.medianResponseSeconds, 15);
  assert.equal(report.calibration.count, 1);
  closeTo(report.calibration.brier, (1 - prediction) ** 2);
  assert.deepEqual(report.linked.map(group => group.count), [0, 1, 1]);
  const gradedDay = report.activity.find(day => day.day === "2026-12-13");
  assert.equal(gradedDay.answers, 1);
  assert.equal(gradedDay.reviews, 1);
  assert.equal(report.practiceDays, 2);
  assert.equal(report.activity.at(-1).reviews, 0);
  assert.throws(() => reviewer.insights("invented"), { status: 400 });
});

test("spacing calibrates conservatively from recorded, independent spaced outcomes", () => {
  const sample = (index, rating, overrides = {}) => ({
    cardId: "card-" + index % 10, at: asOf, intervalDays: 3,
    baselinePredicted: 0.9, predicted: 0.6, rating, ...overrides,
  });
  const repeats = Array.from({ length: 30 }, (_, index) => sample(index, 1));
  const standard = schedulingProfile([], asOf);
  assert.equal(schedulingProfile(repeats.slice(0, 29), asOf).fsrsTarget, 0.9);
  assert.equal(schedulingProfile(repeats.map(r => ({ ...r, cardId: "one-card" })), asOf).samples, 3);
  assert.equal(schedulingProfile(repeats.map(r => ({ ...r, linked: true })), asOf).samples, 0);

  const confident = schedulingProfile(repeats, asOf);
  const difficult = schedulingProfile(repeats.map(r => ({ ...r, rating: -1 })), asOf);
  assert.ok(confident.fsrsTarget >= 0.87 && confident.fsrsTarget < 0.90);
  assert.ok(difficult.fsrsTarget > 0.90 && difficult.fsrsTarget <= 0.93);
  assert.equal(confident.personalized, true);
  const balanced = repeats.map((r, index) => ({ ...r, rating: index < 3 ? -1 : 0 }));
  assert.ok(Math.abs(schedulingProfile(balanced, asOf).fsrsTarget - 0.9) < 0.0001);

  const first = rateCard(null, asOf, 1, recallForecast(null, asOf, standard));
  const later = first.schedule.due.toISOString();
  const forecast = recallForecast(first, later, confident);
  assert.ok(forecast.predicted > forecast.baselinePredicted);
  const baseRepeat = rateCard(first, later, 1, recallForecast(first, later, standard));
  const personalRepeat = rateCard(first, later, 1, forecast);
  assert.ok(personalRepeat.schedule.due > baseRepeat.schedule.due);
});
