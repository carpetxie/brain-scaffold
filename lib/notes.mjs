import { readFileSync } from "node:fs";

const slugify = title => title.toLowerCase().replace(/[^\w -]/g, "").replaceAll(" ", "-");

export function parseNoteSections(markdown) {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const sections = new Map();
  const open = [];
  let fence;
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^ {0,3}([~]{3,}|\x60{3,})(.*)$/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
        fence = undefined;
      }
      continue;
    }
    if (marker) {
      fence = marker[1];
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*$/);
    if (!heading) continue;
    const [, hashes, headingText] = heading;
    const level = hashes.length;
    const title = headingText.replace(/[ \t]+#+$/, "").trim();
    while (open.length && open.at(-1).level >= level) open.pop().end = index;
    if (level < 2) continue;
    const base = slugify(title);
    if (!base) continue;
    let anchor = base;
    for (let count = 1; sections.has(anchor); count++) anchor = base + "-" + count;
    const section = { anchor, title, level, start: index + 1, end: lines.length };
    open.push(section);
    sections.set(anchor, section);
  }
  return new Map([...sections].map(([anchor, section]) => [anchor, {
    anchor, title: section.title, level: section.level,
    markdown: lines.slice(section.start, section.end).join("\n").trim(),
  }]));
}

export function readNoteSections(path) {
  return parseNoteSections(readFileSync(path, "utf8"));
}
