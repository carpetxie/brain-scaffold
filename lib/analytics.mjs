export const dayLength = 86_400_000;

const dayFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
});
const midnight = day => Date.parse(day + "T00:00:00+08:00");
const kinds = ["fact", "understanding"];
const intervalBounds = [[1, "<1 day"], [3, "1–3 days"], [7, "3–7 days"],
  [21, "7–21 days"], [Infinity, "21+ days"]];
const forecastBounds = [[0.5, "Under 50%"], [0.7, "50–69%"], [0.8, "70–79%"],
  [0.9, "80–89%"], [Infinity, "90–100%"]];

export const shanghaiDay = timestamp => dayFormatter.format(new Date(timestamp));

function average(values) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function byBounds(values, property, bounds) {
  return bounds.map(([end, label], index) => {
    const start = index ? bounds[index - 1][0] : 0;
    return { label, group: values.filter(value => Number.isFinite(value[property]) &&
      value[property] >= start && value[property] < end) };
  });
}

export function reviewIntervals(reviews) {
  return byBounds(reviews, "intervalDays", intervalBounds).map(({ label, group }) => ({
    label,
    ...outcomes(group),
    predicted: average(group.map(review => review.predicted).filter(Number.isFinite)),
  }));
}

function outcomes(reviews) {
  return {
    count: reviews.length,
    retrieved: reviews.filter(review => review.rating >= 0).length,
    fullRecall: reviews.filter(review => review.rating === 1).length,
  };
}

function validForecast(review) {
  return review.intervalDays >= 1 && Number.isFinite(review.intervalDays) &&
    Number.isFinite(review.predicted) && review.predicted >= 0 && review.predicted <= 1;
}

function calibration(reviews) {
  const errors = reviews.map(review => Number(review.rating >= 0) - review.predicted);
  return {
    count: errors.length,
    brier: average(errors.map(error => error ** 2)),
    bias: average(errors),
    bins: byBounds(reviews, "predicted", forecastBounds).map(({ label, group }) => ({
      label,
      count: group.length,
      predicted: average(group.map(review => review.predicted)),
      observed: group.length ? outcomes(group).retrieved / group.length : null,
    })),
  };
}

function responseSeconds(review) {
  const seconds = (Date.parse(review.at) - Date.parse(review.shownAt)) / 1000;
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

function timedResponses(reviews) {
  return reviews.map(review => review.responseSeconds).filter(Number.isFinite);
}

function sessionWindows(sessions, since, now) {
  return sessions.map(session => ({
    start: Math.max(since, Date.parse(session.startedAt)),
    end: Math.min(now, Date.parse(session.endedAt ?? session.endsAt)),
  })).filter(window => window.end > window.start);
}

function dailyActivity(reviews, pending, windows, since, now) {
  // For all-time history, begin on the first day with activity. An unused
  // library still shows today, without implying days of inactivity.
  let first = Number.isFinite(since) ? since : midnight(shanghaiDay(now));
  if (!Number.isFinite(since)) {
    for (const review of reviews) first = Math.min(first, midnight(shanghaiDay(review.at)));
    for (const at of pending) first = Math.min(first, midnight(shanghaiDay(at)));
    for (const window of windows) first = Math.min(first, midnight(shanghaiDay(window.start)));
  }
  const days = new Map();
  for (let date = first; date <= now; date += dayLength) {
    const day = shanghaiDay(date);
    days.set(day, { day, answers: 0, reviews: 0, minutes: 0 });
  }
  for (const review of reviews) {
    const day = days.get(shanghaiDay(review.at));
    day.answers++;
    day.reviews++;
  }
  for (const at of pending) days.get(shanghaiDay(at)).answers++;
  for (const window of windows) {
    let cursor = window.start;
    while (cursor < window.end) {
      const day = shanghaiDay(cursor);
      const end = Math.min(window.end, midnight(day) + dayLength);
      days.get(day).minutes += (end - cursor) / 60_000;
      cursor = end;
    }
  }
  return [...days.values()];
}

function hardCards(reviews, active) {
  const repeats = new Map();
  for (const review of reviews) {
    if (!active.has(review.key) || !(review.intervalDays >= 1)) continue;
    if (!repeats.has(review.key)) repeats.set(review.key, []);
    repeats.get(review.key).push(review);
  }
  const items = [];
  for (const [key, history] of repeats) {
    const card = active.get(key);
    const misses = history.filter(review => review.rating === -1).length;
    const partial = history.filter(review => review.rating === 0).length;
    if (misses + partial < 2) continue;
    items.push({ id: card.id, title: card.title, kind: card.kind, count: history.length,
      misses, partial, medianResponseSeconds: median(timedResponses(history)) });
  }
  return items.sort((a, b) => b.misses - a.misses || b.partial - a.partial || b.count - a.count ||
    a.title.localeCompare(b.title)).slice(0, 8);
}

export function buildInsights({ deck, state, sessions, asOf, period, queue }) {
  const now = Date.parse(asOf);
  const today = shanghaiDay(now);
  const dayStart = midnight(today);
  const since = period === "all" ? -Infinity : dayStart - (Number(period) - 1) * dayLength;
  const lastFourWeeks = dayStart - 27 * dayLength;
  const practiceDays = new Set(state.reviews.filter(review => {
    const at = Date.parse(review.at);
    return at >= lastFourWeeks && at <= now;
  }).map(review => shanghaiDay(review.at))).size;
  const reviews = state.reviews.filter(review => {
    const at = Date.parse(review.at);
    return at >= since && at <= now;
  }).map(review => ({ ...review, responseSeconds: responseSeconds(review) }));
  const pending = [...state.pending.values()].filter(timestamp => {
    const at = Date.parse(timestamp);
    return at >= since && at <= now;
  });
  const windows = sessionWindows(sessions, since, now);
  const activity = dailyActivity(reviews, pending, windows, since, now);
  const active = new Map();
  let dueToday = 0, overdue = 0, suspended = 0, studiedCards = 0;
  const stabilities = [];
  for (const card of deck.values()) {
    if (state.suspended.has(card.id)) { suspended++; continue; }
    if (card.status !== "active") continue;
    const key = card.id + ":" + card.revision;
    active.set(key, card);
    const latest = state.latest.get(key);
    if (latest) {
      studiedCards++;
      const stability = latest.schedule?.stability;
      if (Number.isFinite(stability) && stability > 0) stabilities.push(stability);
    }
    if (latest && !state.pending.has(key) && state.skipped.get(key) !== today) {
      const due = Date.parse(latest.schedule?.due);
      if (due < dayStart) overdue++;
      else if (due < dayStart + dayLength) dueToday++;
    }
  }
  const forecasts = reviews.filter(validForecast);
  const results = outcomes(reviews);
  const responses = timedResponses(reviews);
  return {
    period, asOf, practiceDays,
    workload: {
      answers: results.count + pending.length, reviews: results.count,
      fullRecall: results.fullRecall, retrieved: results.retrieved,
      lapses: reviews.filter(review => review.intervalDays >= 1 && review.rating === -1).length,
      activeCards: active.size, studiedCards, pending: state.pending.size, overdue,
      medianResponseSeconds: median(responses), responseSamples: responses.length,
      sessionMinutes: activity.reduce((sum, day) => sum + day.minutes, 0),
    },
    activity,
    kinds: kinds.map(kind => {
      const matching = reviews.filter(review => review.kind === kind);
      return { kind, ...outcomes(matching), medianResponseSeconds: median(timedResponses(matching)),
        intervals: reviewIntervals(matching).map(({ predicted: _, ...interval }) => interval) };
    }),
    calibration: { ...calibration(forecasts), byKind: kinds.map(kind => ({
      kind, ...calibration(forecasts.filter(review => review.kind === kind)),
    })) },
    trouble: hardCards(reviews, active),
    linked: [[true, "Linked prompts"], [false, "Standard prompts"], [null, "Type not recorded"]]
      .map(([value, label]) => ({ label, ...outcomes(reviews.filter(review => (review.linked ?? null) === value)) })),
    schedule: { dueToday, overdue, newCards: queue.new.length, familiar: queue.familiar.length,
      waiting: queue.waiting, locked: queue.locked, suspended, medianStabilityDays: median(stabilities) },
  };
}
