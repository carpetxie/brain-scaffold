import { readFileSync } from "node:fs";
import { parseDeck } from "./deck.mjs";
import { parseNoteSections } from "./notes.mjs";
import { parseReadings } from "./readings.mjs";

const brain = readFileSync("brain.md", "utf8");
const sections = parseNoteSections(brain);
const cards = parseDeck(readFileSync("shadow-brain.md", "utf8"), brain);
const readings = parseReadings(readFileSync("readings.md", "utf8"));
for (const item of readings.values()) {
  for (const anchor of item.notes) {
    if (!sections.has(anchor)) throw new Error("Reading " + item.id + " links to a missing heading " + anchor);
  }
}
const topics = new Set([...cards.values()].flatMap(card => card.topics));
const links = [...cards.values()].reduce((total, card) => total + card.links.length, 0);
console.log(cards.size + " cards, " + topics.size + " topics, " + links + " typed links.");
console.log(readings.size + " reading entries. All note links resolve.");
