import { readFileSync } from "node:fs";
import { parseNoteSections } from "./notes.mjs";

const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const relations = new Set(["requires", "related", "applies", "contrasts"]);
export function parseDeck(markdown, brain) {
  const anchors = parseNoteSections(brain);
  const blocks = markdown.replace(/\r\n?/g, "\n").split(/^## /m).slice(1);
  if (!blocks.length) throw new Error("The shadow brain has no cards.");
  const cards = new Map();
  for (const block of blocks) {
    const match = block.trim().match(/^([^\n]+)\n\n<!-- memory: ([^\n]+) -->\n\n### Prompt\n\n([\s\S]+?)\n\n### Answer\n\n([\s\S]+?)\n\n### Rubric\n\n([\s\S]+)$/);
    if (!match) throw new Error("Invalid card block near " + block.split("\n")[0]);
    const [, title, metadata, rawPrompt, rawAnswer, rawRubric] = match;
    let fields;
    try { fields = JSON.parse(metadata); }
    catch { throw new Error("Invalid card metadata near " + title); }
    if (!fields || typeof fields !== "object") throw new Error("Invalid metadata near " + title);
    const { id, kind, topics, source, links = [], revision = 1, status = "active" } = fields;
    const rubric = rawRubric.trim().split("\n").map(line => {
      if (!/^- \S/.test(line)) throw new Error("Invalid rubric in " + title);
      return line.slice(2).trim();
    });
    const prompt = rawPrompt.trim();
    const answer = rawAnswer.trim();
    if (typeof id !== "string" || !slug.test(id) || cards.has(id)) throw new Error("Invalid or duplicate card ID in " + title);
    if (!["fact", "understanding"].includes(kind) || !["active", "reference"].includes(status) ||
        !Number.isSafeInteger(revision) || revision < 1 || !anchors.has(source) || !prompt || !answer ||
        !Array.isArray(topics) || !topics.length || new Set(topics).size !== topics.length ||
        topics.some(t => typeof t !== "string" || !t.split("/").every(part => slug.test(part)))) {
      throw new Error("Invalid type, source, revision, or topics in " + id);
    }
    if (!Array.isArray(links) || links.some(link => !Array.isArray(link) || link.length !== 2 ||
        !relations.has(link[0]) || typeof link[1] !== "string" || !slug.test(link[1]) || link[1] === id) ||
        new Set(links.map(link => link.join(":"))).size !== links.length) {
      throw new Error("Invalid links in " + id);
    }
    cards.set(id, { id, title, kind, topics, source, links, revision, status, prompt, answer, rubric });
  }
  const complete = new Set();
  const path = new Set();
  function visit(card) {
    if (path.has(card.id)) throw new Error("Prerequisite cycle through " + card.id);
    if (complete.has(card.id)) return;
    path.add(card.id);
    for (const [relation, id] of card.links) {
      const other = cards.get(id);
      if (!other) throw new Error("Unknown link " + id + " in " + card.id);
      if (relation === "requires") visit(other);
    }
    path.delete(card.id);
    complete.add(card.id);
  }
  for (const card of cards.values()) visit(card);
  return cards;
}

export function readDeck(deckPath, brainPath) {
  return parseDeck(readFileSync(deckPath, "utf8"), readFileSync(brainPath, "utf8"));
}
