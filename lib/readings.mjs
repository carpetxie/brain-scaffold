import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { readNoteSections } from "./notes.mjs";
import { RequestError } from "./request-error.mjs";

const header = "# Reading list\n\nPlanned and finished readings. Linked notes live in [brain.md](brain.md).\n";
const idPattern = /^[a-z0-9][a-z0-9-]{0,99}$/;
const anchorPattern = /^[a-z0-9_-]{1,180}$/;
const topicPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*$/;
const version = item => createHash("sha256").update(JSON.stringify(item)).digest("hex");
const quote = String.fromCharCode(96);
const ticked = value => quote + value + quote;

function invalid(message) {
  throw new RequestError(message);
}

function titleForUrl(url) {
  const host = url.hostname.replace(/^www\./i, "");
  let segment = url.pathname.split("/").filter(Boolean).at(-1) ?? "";
  try { segment = decodeURIComponent(segment); } catch {}
  segment = segment.replace(/\.(?:pdf|html?|aspx?)$/i, "").replace(/[-_]+/g, " ")
    .replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  if (!/\p{L}{2}/u.test(segment)) return host.slice(0, 240);
  const label = segment[0].toUpperCase() + segment.slice(1);
  return (label.slice(0, 160) + " · " + host).slice(0, 240).toWellFormed();
}

function normalize(input, sections) {
  const { title = "", status = "planned", format, url = "", topics = [], notes = [] } = input;
  if (typeof title !== "string" || title.length > 240 || /[\r\n\f]/.test(title)) {
    invalid("Use a reading title between 1 and 240 characters on one line.");
  }
  if (typeof url !== "string" || url.length > 3000) invalid("The source URL is too long or invalid.");
  let parsed;
  if (url.trim()) {
    const source = url.trim();
    const bareDomain = /^(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(source);
    try { parsed = new URL(bareDomain ? "https://" + source : source); }
    catch { invalid("Enter a complete HTTP or HTTPS source URL."); }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password ||
        /[<>\s]/u.test(parsed.href)) {
      invalid("Enter a public-style HTTP or HTTPS link without sign-in credentials.");
    }
  }
  if (!title.trim() && !parsed) invalid("Add a source URL or a reading title.");
  const inferredFormat = parsed && /(?:\.pdf\/?$|\/pdf(?:\/|$))/i.test(parsed.pathname) ? "pdf" : "website";
  const resolvedFormat = format == null ? inferredFormat : format;
  if (!["planned", "read"].includes(status) || !["website", "pdf"].includes(resolvedFormat)) {
    invalid("Choose a valid reading status and format.");
  }
  if (!Array.isArray(topics) || topics.length > 20 ||
      topics.some(topic => typeof topic !== "string" || topic.length > 100 || !topicPattern.test(topic))) {
    invalid("Use up to 20 topic tags such as genomics/chromatin.");
  }
  if (!Array.isArray(notes) || notes.length > 30 ||
      notes.some(anchor => typeof anchor !== "string" || !anchorPattern.test(anchor))) {
    invalid("Choose up to 30 Brain sections.");
  }
  if (sections && notes.some(anchor => !sections.has(anchor))) {
    invalid("One of the linked Brain sections is missing. Remove it or select an existing section.");
  }
  return { title: title.trim().toWellFormed() || titleForUrl(parsed), status, format: resolvedFormat, url: parsed?.href ?? "",
    topics: [...new Set(topics)], notes: [...new Set(notes)] };
}

export function parseReadings(markdown) {
  const rows = new Map();
  const blocks = markdown.replace(/\r\n?/g, "\n").split(/^## /m).slice(1);
  for (const block of blocks) {
    const [title, ...lines] = block.trimEnd().split("\n");
    const fields = new Map();
    for (const line of lines.filter(Boolean)) {
      const field = line.match(/^- (ID|Status|Format|URL|Topics|Notes|Tagging|Title source): (.+)$/);
      if (!field || fields.has(field[1])) throw new Error("Invalid reading entry near " + title);
      fields.set(field[1], field[2]);
    }
    const id = fields.get("ID")?.replace(/^\x60|\x60$/g, "");
    if (!id || !idPattern.test(id) || rows.has(id)) throw new Error("Invalid or duplicate reading ID near " + title);
    const rawTopics = fields.get("Topics") ?? "";
    const rawNotes = fields.get("Notes") ?? "";
    const topics = [...rawTopics.matchAll(/\x60([^\x60]+)\x60/g)].map(match => match[1]);
    const notes = [...rawNotes.matchAll(/\]\(brain\.md#([a-z0-9_-]+)\)/g)].map(match => match[1]);
    if ((rawTopics && !topics.length) || (rawNotes && !notes.length)) throw new Error("Invalid reading links near " + title);
    try {
      if (!title.trim() || !fields.has("Status") || !fields.has("Format") ||
          (fields.has("Tagging") && fields.get("Tagging") !== "Pending") ||
          (fields.has("Title source") && fields.get("Title source") !== "URL")) {
        throw new Error("Missing or invalid reading fields.");
      }
      const item = normalize({
        title, status: fields.get("Status")?.toLowerCase(), format: fields.get("Format")?.toLowerCase(),
        url: fields.get("URL")?.replace(/^<|>$/g, ""), topics, notes,
      });
      rows.set(id, { id, ...item,
        needsTags: Boolean(item.url && !item.topics.length),
        titleFromUrl: Boolean(item.url && fields.has("Title source")),
      });
    } catch (error) {
      throw new Error("Invalid reading entry near " + title + ". " + error.message);
    }
  }
  return rows;
}

function showNotes(notes, sections) {
  return notes.map(anchor => {
    const label = (sections.get(anchor)?.title ?? anchor).replace(/[\\[\]]/g, "\\$&");
    return "[" + label + "](brain.md#" + anchor + ")";
  }).join(", ");
}

function serialize(rows, sections, original) {
  const intro = original.split(/^## /m, 1)[0].trimEnd() || header.trimEnd();
  const blocks = [...rows.values()].map(item => [
    "## " + item.title,
    "",
    "- ID: " + ticked(item.id),
    "- Status: " + (item.status === "planned" ? "Planned" : "Read"),
    "- Format: " + (item.format === "pdf" ? "PDF" : "Website"),
    ...(item.url ? ["- URL: <" + item.url + ">"] : []),
    ...(item.needsTags ? ["- Tagging: Pending"] : []),
    ...(item.titleFromUrl ? ["- Title source: URL"] : []),
    ...(item.topics.length ? ["- Topics: " + item.topics.map(ticked).join(", ")] : []),
    ...(item.notes.length ? ["- Notes: " + showNotes(item.notes, sections)] : []),
  ].join("\n"));
  return intro + (blocks.length ? "\n\n" + blocks.join("\n\n") : "") + "\n";
}

export function createReadingStore({ readingsPath, brainPath }) {
  function raw() {
    try { return readFileSync(readingsPath, "utf8"); }
    catch (error) {
      if (error.code === "ENOENT") return header;
      throw error;
    }
  }

  function save(rows, original, sections) {
    const staging = readingsPath + "." + randomUUID() + ".tmp";
    writeFileSync(staging, serialize(rows, sections, original), { mode: 0o600, flag: "wx", flush: true });
    try {
      if (raw() !== original) throw new RequestError("The reading list changed. Refresh and try again.", 409);
      renameSync(staging, readingsPath);
    } finally {
      try { unlinkSync(staging); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }

  function update(input, id) {
    const original = raw();
    const rows = parseReadings(original);
    const sections = readNoteSections(brainPath);
    const previous = id ? rows.get(id) : null;
    if (id && !previous) throw new RequestError("Reading not found.", 404);
    if (previous && input.version !== version(previous)) {
      throw new RequestError("This reading changed. Refresh before editing it again.", 409);
    }
    const fields = { ...previous, ...input };
    const keepsPlaceholder = previous?.titleFromUrl &&
      (input.title === undefined || input.title === previous.title);
    if (keepsPlaceholder && input.url && input.url !== previous.url) fields.title = "";
    const reading = { id: id ?? "reading-" + randomUUID(), ...normalize(fields, sections) };
    reading.needsTags = Boolean(reading.url && !reading.topics.length);
    reading.titleFromUrl = Boolean(reading.url && (!fields.title?.trim() || keepsPlaceholder));
    if (reading.url && [...rows.values()].some(other => other.id !== reading.id && other.url === reading.url)) {
      throw new RequestError("That URL is already on the reading list.", 409);
    }
    rows.set(reading.id, reading);
    save(rows, original, sections);
    return { ...reading, version: version(reading) };
  }

  return {
    list: () => ({
      items: [...parseReadings(raw()).values()].map(item => ({ ...item, version: version(item) })),
      sections: [...readNoteSections(brainPath).values()].map(({ anchor, title, level }) => ({ anchor, title, level })),
    }),
    inbox: () => [...parseReadings(raw()).values()].filter(item => item.needsTags),
    note: anchor => {
      const note = readNoteSections(brainPath).get(anchor);
      if (!note) throw new RequestError("That Brain section no longer has this heading.", 404);
      return note;
    },
    cardSources: () => {
      const byAnchor = new Map();
      for (const { id, title, notes, status } of parseReadings(raw()).values()) {
        for (const anchor of notes) {
          if (!byAnchor.has(anchor)) byAnchor.set(anchor, []);
          byAnchor.get(anchor).push({ id, title, status });
        }
      }
      return byAnchor;
    },
    add: input => update(input),
    update: (id, input) => update(input, id),
  };
}
