import { randomUUID } from "node:crypto";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { buildInsights, dayLength, reviewIntervals, shanghaiDay } from "./analytics.mjs";
import { readDeck } from "./deck.mjs";
import { contextMarkdown, parseGrades, sessionMarkdown, writeArchive } from "./export.mjs";
import { RequestError } from "./request-error.mjs";
import { rateCard, recallForecast, schedulingProfile, validRating } from "./scheduler.mjs";

const duration = 20 * 60_000;
const exposureGap = 2 * dayLength;
const stopActions = new Set(["review", "answer", "skip", "suspend"]);
const cardKey = (id, revision) => id + ":" + revision;

function text(value, max, label, required = true) {
  if (!required && value === undefined) return "";
  if (typeof value !== "string" || value.length > max || (required && !value.trim())) {
    throw new RequestError(label + " must be " + (required ? "nonempty and " : "") + "at most " + max + " characters.");
  }
  return value.trim();
}

const visibleText = value => value
  .replace(/\*\*([^*\n]+)\*\*|\x60([^\x60\n]+)\x60/g, (_, bold, code) => bold ?? code)
  .replace(/\s+/g, " ").trim();

function gradingKeywords(values, card) {
  if (!Array.isArray(values) || values.length > 4) {
    throw new RequestError("Choose up to four grading keywords or phrases.");
  }
  const sources = [card.answer, ...card.rubric].map(value => visibleText(value).toLowerCase());
  const keywords = values.map(value => text(typeof value === "string" ? visibleText(value) : value, 60, "Keyword"));
  const lower = keywords.map(keyword => keyword.toLowerCase());
  if (new Set(lower).size !== keywords.length || lower.some(keyword => !sources.some(source => source.includes(keyword)))) {
    throw new RequestError("Choose distinct phrases from the answer or recall criteria.");
  }
  return keywords;
}

function fold(events) {
  const latest = new Map();
  const histories = new Map();
  const exposed = new Map();
  const pending = new Map();
  const skipped = new Map();
  const suspended = new Set();
  const grades = new Map();
  const reviews = [];
  for (const event of events) {
    if (event.type === "grade") grades.set(event.data.answerId, event.data);
  }
  for (const event of events) {
    const key = cardKey(event.cardId, event.revision);
    if (event.type === "suspend") suspended.add(event.cardId);
    if (event.type === "resume") suspended.delete(event.cardId);
    if (event.type === "skip") skipped.set(key, event.data.day);
    if (["review", "answer", "exposure"].includes(event.type) && event.at > (exposed.get(key) ?? "")) {
      exposed.set(key, event.at);
    }
    const result = event.type === "review" ? event.data : grades.get(event.id);
    if (event.type === "answer" && !result) pending.set(key, event.at);
    if (result) {
      const review = { ...result, key, cardId: event.cardId, at: event.at, kind: event.data.card.kind,
        linked: event.data.linked, shownAt: event.data.shownAt };
      latest.set(key, review);
      if (!histories.has(key)) histories.set(key, []);
      histories.get(key).push(review);
      reviews.push(review);
    }
  }
  return { latest, histories, exposed, pending, skipped, suspended, grades, reviews };
}

function reviewQueue(deck, state, now, excluded = new Set()) {
  const queue = { due: [], new: [], familiar: [], waiting: 0, locked: 0, nextDueAt: null };
  const today = shanghaiDay(now);
  const relatedExposure = new Map();
  // A studied reference linked back to a card on the same topic signals
  // familiarity after a merge. It supplies no grade or schedule for that card.
  for (const source of deck.values()) {
    const at = state.exposed.get(cardKey(source.id, source.revision));
    if (source.status !== "reference" || !at) continue;
    for (const [relation, id] of source.links) {
      if (relation !== "related") continue;
      const target = deck.get(id);
      if (target.status !== "active" || !(source.source === target.source ||
          source.topics.some(topic => target.topics.includes(topic)))) continue;
      if (at > (relatedExposure.get(id) ?? "")) relatedExposure.set(id, at);
    }
  }
  const later = at => {
    if (queue.nextDueAt === null || at < queue.nextDueAt) queue.nextDueAt = at;
  };
  for (const card of deck.values()) {
    const key = cardKey(card.id, card.revision);
    if (card.status !== "active" || state.suspended.has(card.id) || state.pending.has(key) ||
        state.skipped.get(key) === today || excluded.has(key)) continue;
    const review = state.latest.get(key);
    if (review) {
      if (review.schedule.due <= now) queue.due.push(card);
      else later(review.schedule.due);
      continue;
    }
    const unlocked = card.links.every(([relation, target]) => {
      if (relation !== "requires") return true;
      const prerequisite = deck.get(target);
      return prerequisite.status !== "active" || state.suspended.has(target) ||
        state.latest.has(cardKey(target, prerequisite.revision));
    });
    if (!unlocked) { queue.locked++; continue; }
    const direct = state.exposed.get(key) ?? "";
    const related = relatedExposure.get(card.id) ?? "";
    const lastExposure = direct > related ? direct : related;
    if (!lastExposure) {
      queue.new.push(card);
    } else {
      const readyAt = new Date(Date.parse(lastExposure) + exposureGap).toISOString();
      if (readyAt <= now) queue.familiar.push(card);
      else {
        queue.waiting++;
        later(readyAt);
      }
    }
  }
  queue.due.sort((a, b) => state.latest.get(cardKey(a.id, a.revision)).schedule.due
    .localeCompare(state.latest.get(cardKey(b.id, b.revision)).schedule.due));
  return queue;
}

function chooseCard(deck, state, entries, now) {
  const encountered = entries.filter(event => stopActions.has(event.type));
  const excluded = new Set(encountered.map(event => cardKey(event.cardId, event.revision)));
  const queue = reviewQueue(deck, state, now, excluded);
  const turn = ["new", "due", "due", "familiar"][encountered.length % 4];
  const kind = [turn, "due", "new", "familiar"].find(name => queue[name].length);
  if (!kind) return null;
  const pool = queue[kind];
  const answered = encountered.filter(event => event.type === "review" || event.type === "answer");
  const earlier = answered.at(-3);
  if (earlier && answered.length % 4 === 3) {
    const previous = deck.get(earlier.cardId);
    const linked = pool.find(candidate => candidate.kind === "understanding" &&
      (candidate.links.some(([, id]) => id === earlier.cardId) ||
      previous?.links.some(([, id]) => id === candidate.id)));
    if (linked) return { card: linked, linked: true, queue: kind };
  }
  const last = deck.get(answered.at(-1)?.cardId);
  const next = pool.find(card => !last?.topics.some(topic => card.topics.includes(topic))) ?? pool[0];
  return { card: next, linked: false, queue: kind };
}

function overviewStats(deck, state, now) {
  const queue = reviewQueue(deck, state, now);
  const byKind = ["fact", "understanding"].map(kind => {
    const relevant = state.reviews.filter(review => review.kind === kind);
    return {
      kind, reviewed: relevant.length, successful: relevant.filter(review => review.rating === 1).length,
      intervals: reviewIntervals(relevant).map(({ label, count, fullRecall, predicted }) => ({
        label, count, recalled: fullRecall, predicted,
      })),
    };
  });
  return { due: queue.due.length, newCards: queue.new.length, familiar: queue.familiar.length,
    waiting: queue.waiting, locked: queue.locked, nextDueAt: queue.nextDueAt, pending: state.pending.size,
    suspended: [...deck.keys()].filter(id => state.suspended.has(id)).length,
    reviews: state.reviews.length, byKind };
}

const decodeEvent = ({ card_id: cardId, session_id: sessionId, data, ...row }) =>
  ({ ...row, cardId, sessionId, data: JSON.parse(data) });
const decodeSession = ({ started_at: startedAt, ends_at: endsAt, ended_at: endedAt, current, ...row }) =>
  ({ ...row, startedAt, endsAt, endedAt, current: current ? JSON.parse(current) : null });

export function createReviewer({ deckPath, brainPath, dataDir, clock, readingInbox = () => [] }) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, "review.sqlite");
  const db = new DatabaseSync(dbPath);
  chmodSync(dbPath, 0o600);
  db.exec(
    "PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;" +
    "CREATE TABLE IF NOT EXISTS sessions (" +
    "id TEXT PRIMARY KEY, mode TEXT NOT NULL, started_at TEXT NOT NULL, ends_at TEXT NOT NULL, " +
    "ended_at TEXT, current TEXT, feedback TEXT);" +
    "CREATE UNIQUE INDEX IF NOT EXISTS one_active_session ON sessions ((1)) WHERE ended_at IS NULL;" +
    "CREATE TABLE IF NOT EXISTS events (" +
    "id INTEGER PRIMARY KEY, type TEXT NOT NULL, session_id TEXT REFERENCES sessions(id), " +
    "card_id TEXT NOT NULL, revision INTEGER NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL, " +
    "undone INTEGER NOT NULL DEFAULT 0);" +
    "CREATE INDEX IF NOT EXISTS events_session ON events (session_id, id);" +
    "CREATE INDEX IF NOT EXISTS events_keywords ON events (card_id, revision, id) " +
    "WHERE type = 'keywords' AND undone = 0;"
  );
  const all = db.prepare("SELECT * FROM events WHERE undone = 0 ORDER BY id");
  const bySession = db.prepare("SELECT * FROM events WHERE session_id = ? AND undone = 0 ORDER BY id");
  const latestKeywords = db.prepare("SELECT data FROM events WHERE card_id = ? AND revision = ? " +
    "AND type = 'keywords' AND undone = 0 ORDER BY id DESC LIMIT 1");
  const findSession = db.prepare("SELECT * FROM sessions WHERE id = ?");
  const activeSession = db.prepare("SELECT * FROM sessions WHERE ended_at IS NULL");
  const listPast = db.prepare("SELECT * FROM sessions WHERE ended_at IS NOT NULL ORDER BY started_at DESC, id DESC");
  const sessionTimes = db.prepare("SELECT started_at AS startedAt, ends_at AS endsAt, ended_at AS endedAt FROM sessions");
  const replaceCurrent = db.prepare("UPDATE sessions SET current = ? WHERE id = ?");
  const closeSession = db.prepare("UPDATE sessions SET ended_at = ?, current = NULL WHERE id = ?");
  const log = db.prepare("INSERT INTO events (type, session_id, card_id, revision, at, data) VALUES (?, ?, ?, ?, ?, ?)");
  let cachedDeck;
  let clockTime = "";

  function loadSession(id) {
    const row = findSession.get(id);
    if (!row) throw new RequestError("Session not found.", 404);
    return decodeSession(row);
  }
  function loadActive() {
    const row = activeSession.get();
    return row ? decodeSession(row) : null;
  }
  const sessionEvents = id => bySession.all(id).map(decodeEvent);
  const keywordsFor = card => {
    const row = latestKeywords.get(card.id, card.revision);
    return row ? JSON.parse(row.data).keywords : [];
  };
  const deck = () => (cachedDeck ??= readDeck(deckPath, brainPath));
  const state = () => fold(all.all().map(decodeEvent));

  function append(type, session, card, data = {}, at = clockTime) {
    return Number(log.run(type, session?.id ?? null, card.id, card.revision, at, JSON.stringify(data)).lastInsertRowid);
  }

  function summary(session, entries = sessionEvents(session.id)) {
    return {
      id: session.id, mode: session.mode, startedAt: session.startedAt, endsAt: session.endsAt,
      endedAt: session.endedAt, feedback: session.feedback,
      answers: entries.filter(event => event.type === "review" || event.type === "answer").length,
      edits: entries.filter(event => event.type === "edit").length,
      graded: entries.filter(event => event.type === "review" || event.type === "grade").length,
      canUndo: !session.endedAt && entries.some(event => stopActions.has(event.type)),
    };
  }

  function setCurrent(session, current) {
    replaceCurrent.run(current ? JSON.stringify(current) : null, session.id);
    session.current = current;
  }

  function view(session) {
    const entries = sessionEvents(session.id);
    let next = null;
    if (!session.endedAt) {
      let current = session.current;
      let card = current ? deck().get(current.cardId) : null;
      const legacyPrompt = session.mode === "self" && current && !current.revealedAt && current.queue === undefined;
      if (!card || card.status !== "active" || card.revision !== current.revision || legacyPrompt) {
        const selection = chooseCard(deck(), state(), entries, clockTime);
        card = selection?.card;
        current = card ? { id: randomUUID(), cardId: card.id, revision: card.revision,
          at: clockTime, linked: selection.linked, queue: selection.queue } : null;
        setCurrent(session, current);
      }
      if (card) {
        next = { id: card.id, revision: card.revision, presentationId: current.id,
          kind: card.kind, prompt: card.prompt, linked: current.linked, queue: current.queue };
        if (current.revealedAt) {
          Object.assign(next, { title: card.title, answer: card.answer,
            rubric: card.rubric, topics: card.topics, response: current.response,
            keywords: keywordsFor(card), attemptKeywords: current.attemptKeywords ?? [] });
        }
      }
    }
    return { now: clockTime, session: summary(session, entries), next };
  }

  function archive(id) {
    const session = loadSession(id);
    const events = sessionEvents(id);
    const readings = pendingReadings();
    writeArchive(dataDir, id, sessionMarkdown(session, events, false, readings),
      sessionMarkdown(session, events, true, readings));
  }

  function pendingReadings() {
    try { return readingInbox(); }
    catch (error) {
      console.error("Could not load the reading inbox:", error.message);
      return null;
    }
  }

  function transaction(work) {
    let archiveId;
    let output;
    clockTime = clock().toISOString();
    cachedDeck = null;
    db.exec("BEGIN IMMEDIATE");
    try {
      const active = loadActive();
      if (active && active.endsAt <= clockTime) {
        closeSession.run(active.endsAt, active.id);
        archiveId = active.id;
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    if (archiveId) {
      archiveSafely(archiveId);
      archiveId = undefined;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      output = work(id => { archiveId = id; });
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    if (archiveId) archiveSafely(archiveId);
    return output;
  }

  function archiveSafely(id) {
    try { archive(id); }
    catch (error) { console.error("Session is saved in SQLite; could not write Markdown export:", error.message); }
  }

  function act(id, input, markArchive) {
    const session = loadSession(id);
    const { action, cardId, revision, presentationId, rating, response } = input;
    if (action === "end") {
      if (!session.endedAt) {
        closeSession.run(clockTime, id);
        markArchive(id);
      }
      return view(loadSession(id));
    }
    if (session.endedAt) throw new RequestError("This session has ended.", 409);
    if (action === "undo") {
      const last = sessionEvents(id).findLast(event => stopActions.has(event.type));
      if (!last) throw new RequestError("There is no action to undo.", 409);
      db.prepare("UPDATE events SET undone = 1 WHERE id = ?").run(last.id);
      const card = deck().get(last.cardId);
      const answer = sessionEvents(id).findLast(event =>
        event.type === "answer" && event.cardId === last.cardId && event.revision === last.revision);
      const current = card?.revision === last.revision ? {
        id: randomUUID(), cardId: card.id, revision: card.revision, at: clockTime, linked: false,
        queue: last.data.queue ?? null,
      } : null;
      if (current && answer) Object.assign(current, {
        at: answer.data.shownAt, revealedAt: answer.at, response: answer.data.response,
        forecast: answer.data.forecast, attemptKeywords: answer.data.keywords,
      });
      setCurrent(session, current);
      return view(session);
    }
    const current = session.current;
    const card = deck().get(cardId);
    if (!current || current.id !== presentationId || current.cardId !== cardId ||
        current.revision !== revision || card?.revision !== revision || card?.status !== "active") {
      throw new RequestError("This card changed or was already advanced. Refresh the session.", 409);
    }
    const recordedCard = { title: card.title, prompt: card.prompt, answer: card.answer,
      rubric: card.rubric, kind: card.kind, source: card.source, topics: card.topics };
    const attempt = { card: recordedCard, shownAt: current.at, linked: current.linked, queue: current.queue };
    switch (action) {
      case "reveal": {
        if (!current.revealedAt) {
          const typed = session.mode === "ai" ? text(response, 8000, "Response") : undefined;
          const snapshot = state();
          const previous = snapshot.latest.get(cardKey(cardId, revision));
          const forecast = recallForecast(previous, clockTime, schedulingProfile(snapshot.reviews, clockTime));
          const attemptKeywords = keywordsFor(card);
          if (session.mode === "ai") append("answer", session, card,
            { ...attempt, response: typed, forecast, keywords: attemptKeywords });
          else append("exposure", session, card, { queue: current.queue });
          setCurrent(session, { ...current, revealedAt: clockTime, response: typed, forecast, attemptKeywords });
        }
        break;
      }
      case "keywords": {
        if (!current.revealedAt) throw new RequestError("Reveal the answer to choose grading keywords.");
        append("keywords", session, card, { keywords: gradingKeywords(input.keywords, card) });
        break;
      }
      case "rate": {
        if (!current.revealedAt || session.mode !== "self" || !validRating(rating)) {
          throw new RequestError("Reveal the answer in self-grade mode and select −1, 0, or +1.");
        }
        const previous = state().latest.get(cardKey(cardId, revision));
        append("review", session, card, { ...attempt, keywords: current.attemptKeywords ?? [],
          ...rateCard(previous, current.revealedAt, rating, current.forecast) }, current.revealedAt);
        setCurrent(session, null);
        break;
      }
      case "advance":
        if (session.mode !== "ai" || !current.revealedAt) throw new RequestError("Record your response first.");
        setCurrent(session, null);
        break;
      case "skip":
      case "suspend":
        append(action, session, card, { card: recordedCard, day: shanghaiDay(clockTime), queue: current.queue });
        setCurrent(session, null);
        break;
      case "edit":
        append("edit", session, card, { card: recordedCard, text: text(input.text, 8000, "Edit") });
        break;
      default:
        throw new RequestError("Unknown session action.");
    }
    return view(session);
  }

  return {
    overview: () => transaction(() => {
      const running = loadActive();
      return { now: clockTime, totalCards: deck().size,
        activeSession: running ? summary(running) : null,
        pastSessions: listPast.all().map(row => summary(decodeSession(row))),
        stats: overviewStats(deck(), state(), clockTime) };
    }),
    insights: (period = "30") => transaction(() => {
      if (!["30", "90", "all"].includes(period)) throw new RequestError("Choose 30 days, 90 days, or all time.");
      const snapshot = state();
      const profile = schedulingProfile(snapshot.reviews, clockTime);
      const { offset: _, ...personalization } = profile;
      const queue = reviewQueue(deck(), snapshot, clockTime);
      const insights = buildInsights({ deck: deck(), state: snapshot, sessions: sessionTimes.all(), asOf: clockTime, period, queue });
      return { ...insights, personalization };
    }),
    start: mode => transaction(() => {
      if (!["self", "ai"].includes(mode)) throw new RequestError("Choose self or AI grading.");
      const existing = loadActive();
      if (existing) return view(existing);
      const id = randomUUID();
      db.prepare("INSERT INTO sessions (id, mode, started_at, ends_at) VALUES (?, ?, ?, ?)")
        .run(id, mode, clockTime, new Date(Date.parse(clockTime) + duration).toISOString());
      return view(loadSession(id));
    }),
    session: id => transaction(() => view(loadSession(id))),
    act: (id, input) => transaction(mark => act(id, input, mark)),
    library: () => transaction(() => {
      const { suspended } = state();
      return { cards: [...deck().values()].map(card => ({ ...card, suspended: suspended.has(card.id) })) };
    }),
    resume: id => transaction(() => {
      const card = deck().get(id);
      if (!card) throw new RequestError("Card not found.", 404);
      if (state().suspended.has(id)) append("resume", null, card);
      return { ok: true };
    }),
    export: (id, editsOnly) => transaction(() =>
      sessionMarkdown(loadSession(id), sessionEvents(id), editsOnly, pendingReadings())),
    context: () => transaction(() => {
      const snapshot = state();
      const profile = schedulingProfile(snapshot.reviews, clockTime);
      return contextMarkdown(deck(), snapshot, clockTime, review =>
        recallForecast(review, clockTime, profile).predicted);
    }),
    grades: (id, markdown) => transaction(mark => {
      const session = loadSession(id);
      if (session.mode !== "ai" || !session.endedAt) throw new RequestError("End the AI session before importing grades.", 409);
      const entries = sessionEvents(id);
      const answers = entries.filter(event => event.type === "answer");
      if (!answers.length || entries.some(event => event.type === "grade")) {
        throw new RequestError("This session has no ungraded responses.", 409);
      }
      const parsed = parseGrades(text(markdown, 200_000, "Grade Markdown"));
      if (!parsed || parsed.sessionId !== id || !Array.isArray(parsed.grades) ||
          parsed.grades.length !== answers.length) {
        throw new RequestError("Include exactly one grade per response and use this session's ID.");
      }
      const normalized = new Map();
      for (const grade of parsed.grades) {
        if (!grade || typeof grade.cardId !== "string" || !Number.isSafeInteger(grade.revision) ||
            !validRating(grade.rating)) throw new RequestError("Invalid card ID, revision, or rating in grades.");
        const key = cardKey(grade.cardId, grade.revision);
        if (normalized.has(key)) throw new RequestError("Duplicate card in grades.");
        normalized.set(key, { rating: grade.rating, feedback: text(grade.feedback, 2000, "Feedback", false) });
      }
      const snapshot = state();
      for (const answer of answers) {
        const key = cardKey(answer.cardId, answer.revision);
        const grade = normalized.get(key);
        if (!grade) throw new RequestError("Grade refers to the wrong card or version.");
        append("grade", session, { id: answer.cardId, revision: answer.revision }, {
          ...rateCard(snapshot.latest.get(key), answer.at, grade.rating, answer.data.forecast),
          answerId: answer.id, feedback: grade.feedback,
        });
      }
      db.prepare("UPDATE sessions SET feedback = ? WHERE id = ?")
        .run(text(parsed.summary, 5000, "Summary", false), id);
      mark(id);
      return view(loadSession(id));
    }),
    tick: () => transaction(() => undefined),
    close: () => db.close(),
  };
}
