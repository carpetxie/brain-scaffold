import { createEmptyCard, fsrs, Rating } from "ts-fsrs";
import { dayLength } from "./analytics.mjs";

const target = 0.90;
const options = { enable_short_term: false, enable_fuzz: false };
const baseline = fsrs({ ...options, request_retention: target });
const ratings = new Map([[-1, Rating.Again], [0, Rating.Hard], [1, Rating.Good]]);
const logOdds = value => Math.log(value / (1 - value));
const adjust = (value, offset) => value / (value + (1 - value) * Math.exp(-offset));
export const validRating = rating => ratings.has(rating);

export function schedulingProfile(reviews, now) {
  const asOf = Date.parse(now);
  const since = asOf - 120 * dayLength;
  const samples = [];
  const counts = new Map();
  for (const review of [...reviews].sort((a, b) => b.at.localeCompare(a.at))) {
    const at = Date.parse(review.at);
    if (at < since) break;
    const raw = review.baselinePredicted ?? review.predicted;
    const count = counts.get(review.cardId) ?? 0;
    if (at > asOf || review.linked || !(review.intervalDays >= 1) || !(raw > 0 && raw < 1) || count >= 3) continue;
    samples.push({ raw, recalled: Number(review.rating >= 0) });
    counts.set(review.cardId, count + 1);
  }
  const personalized = samples.length >= 30 && counts.size >= 10;
  let offset = 0;
  if (personalized) {
    // Fit a single log-odds offset with a zero-centered penalty. Limit how
    // far it can move the FSRS target while retaining the same recall goal.
    let low = logOdds(target) - logOdds(0.93);
    let high = logOdds(target) - logOdds(0.87);
    for (let i = 0; i < 20; i++) {
      offset = (low + high) / 2;
      const gradient = samples.reduce((sum, sample) =>
        sum + sample.recalled - adjust(sample.raw, offset), -10 * offset);
      if (gradient > 0) low = offset;
      else high = offset;
    }
  }
  return { personalized, samples: samples.length, cards: counts.size, offset,
    target, fsrsTarget: adjust(target, -offset) };
}

function fsrsCard(json, at) {
  if (!json) return createEmptyCard(new Date(at));
  return { ...json, due: new Date(json.due), last_review: new Date(json.last_review) };
}

export function recallForecast(previous, at, profile) {
  if (!previous) return { intervalDays: null, predicted: null, fsrsTarget: profile.fsrsTarget };
  const card = fsrsCard(previous.schedule, at);
  const now = new Date(at);
  const baselinePredicted = baseline.retrievability(card, now);
  return { intervalDays: (now - card.last_review) / dayLength, baselinePredicted,
    predicted: adjust(baselinePredicted, profile.offset), fsrsTarget: profile.fsrsTarget };
}

export function rateCard(previous, at, rating, forecast) {
  const requestRetention = forecast?.fsrsTarget ?? target;
  const scheduler = requestRetention === target ? baseline : fsrs({ ...options, request_retention: requestRetention });
  const card = fsrsCard(previous?.schedule, at);
  return { rating, ...forecast, fsrsTarget: requestRetention,
    schedule: scheduler.next(card, new Date(at), ratings.get(rating)).card };
}
