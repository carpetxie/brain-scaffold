import { renderNetwork } from './network.js';

const workspace = document.querySelector('#workspace');
const notice = document.querySelector('#notice');
const views = new Set(['review', 'library', 'readings', 'insights', 'network']);
const state = {
  view: 'review',
  navigation: 0,
  overview: null,
  insightsPeriod: '30',
  insightsSnapshot: '',
  insightsRefreshing: false,
  review: null,
  library: null,
  cardsById: new Map(),
  linksTo: new Map(),
  selected: null,
  filters: { query: '', topic: '', kind: '' },
  mode: 'self',
  busy: false,
  expiryCheck: null,
  clockOffset: 0,
  responseDrafts: new Map(),
  editDrafts: new Map(),
};

function el(tag, attrs = {}, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (name.startsWith('on')) {
      element.addEventListener(name.slice(2).toLowerCase(), value);
    } else {
      element.setAttribute(name, value === true ? '' : String(value));
    }
  }
  element.append(...children.flat().filter(child => child != null && typeof child !== 'boolean'));
  return element;
}

function button(label, onClick, style = '', attrs = {}) {
  return el('button', { type: 'button', class: 'button ' + style, onClick, ...attrs }, label);
}

function link(label, href, style = '', attrs = {}) {
  return el('a', { href, class: 'button ' + style, ...attrs }, label);
}

function title(heading, description) {
  return el('header', { class: 'page-title' },
    el('h1', {}, heading),
    description && el('p', {}, description));
}

function phraseMatches(text, phrases) {
  if (!phrases.length) return [];
  const escape = value => value.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
  const alternatives = [...phrases].sort((a, b) => b.length - a.length).map(phrase => {
    const source = phrase.split(/\s+/).map(escape).join('\\s+');
    return (/^[\p{L}\p{N}]/u.test(phrase) ? '(?<![\\p{L}\\p{N}])' : '') + source +
      (/[\p{L}\p{N}]$/u.test(phrase) ? '(?![\\p{L}\\p{N}])' : '');
  });
  const pattern = new RegExp(alternatives.join('|'), 'giu');
  return [...text.matchAll(pattern)].map(match => [match.index, match.index + match[0].length]);
}

function inlineProse(value, phrases) {
  const segments = String(value ?? '').split(/(\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60)/).map((part, index) => {
    if (index % 2 === 0) return { text: part };
    return part.startsWith('**')
      ? { text: part.slice(2, -2), tag: 'strong' }
      : { text: part.slice(1, -1), tag: 'code' };
  });
  const matches = phraseMatches(segments.map(segment => segment.text).join(''), phrases);
  let offset = 0;
  return segments.flatMap(({ text, tag }) => {
    const parts = [];
    let last = 0;
    for (const [start, end] of matches) {
      const from = Math.max(0, start - offset);
      const to = Math.min(text.length, end - offset);
      if (from >= to) continue;
      parts.push(text.slice(last, from), el('mark', { class: 'key-phrase' }, text.slice(from, to)));
      last = to;
    }
    parts.push(text.slice(last));
    offset += text.length;
    return tag ? [el(tag, {}, parts)] : parts;
  });
}

function prose(value, phrases = [], selectable = false) {
  return el('div', { class: 'prose', 'data-keyword-source': selectable }, inlineProse(value, phrases));
}

const kindLabel = kind => kind === 'understanding' ? 'Understanding' : 'Fact';
const modeLabel = mode => mode === 'ai' ? 'Assistant grading' : 'Self-grade';
const topicLabel = topic => topic.split('/').join(' / ');
const plural = (n, singular, fallback = singular + 's') => n + ' ' + (n === 1 ? singular : fallback);
const formatPercent = (n, total) => total ? Math.round(100 * n / total) + '%' : '—';
const sessionPath = (id, tail = '') => '/api/session/' + encodeURIComponent(id) + tail;
const readingLink = id => '#readings/' + encodeURIComponent(id);
const readingPath = id => '/api/readings' + (id ? '/' + encodeURIComponent(id) : '');
const dateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Shanghai',
});

function setNotice(message = '', isError = false) {
  notice.hidden = !message;
  notice.textContent = message;
  notice.dataset.error = String(isError);
  notice.setAttribute('role', isError ? 'alert' : 'status');
}

async function api(path, body) {
  const request = body === undefined
    ? { cache: 'no-store' }
    : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  const response = await fetch(path, request);
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw new Error(result?.error || 'Request failed (' + response.status + ').');
  }
  const data = await response.json();
  if (data.now) state.clockOffset = new Date(data.now).getTime() - Date.now();
  return data;
}

async function perform(work) {
  if (state.busy) return;
  state.busy = true;
  workspace.setAttribute('aria-busy', 'true');
  setNotice();
  try {
    await work();
  } catch (error) {
    setNotice(error.message || 'Something went wrong.', true);
  } finally {
    state.busy = false;
    workspace.removeAttribute('aria-busy');
  }
}

function renderPage(page) {
  workspace.replaceChildren(page);
}

function endLinks(session) {
  return el('div', { class: 'actions' },
    link('Download session Markdown', sessionPath(session.id, '/export'), 'primary', { download: true }),
    session.edits > 0 && link('Download edits', sessionPath(session.id, '/edits'), '', { download: true }));
}

function modeOption(value, name, description) {
  return el('label', { class: 'mode-card' },
    el('input', { name: 'mode', type: 'radio', value, checked: state.mode === value, onChange: () => { state.mode = value; } }),
    el('span', {}, el('strong', {}, name), el('small', {}, description)));
}

function renderLanding() {
  const stats = state.overview?.stats;
  const measures = [
    [stats?.due ?? 0, 'due'],
    [stats?.newCards ?? 0, 'new'],
    [stats?.familiar ?? 0, 'revisit'],
  ];
  const hasCards = measures.some(([count]) => count > 0);
  const sessionForm = el('form', {
    class: 'review-setup stack',
    onSubmit: event => {
      event.preventDefault();
      perform(async () => {
        state.review = await api('/api/session/start', { mode: state.mode });
        state.expiryCheck = null;
        updateReview();
      });
    },
  },
  el('fieldset', { class: 'mode-options' },
    el('legend', {}, 'How do you want to grade?'),
    el('div', { class: 'mode-grid' },
      modeOption('self', 'Self-grade', 'Recall, reveal, then rate yourself.'),
      modeOption('ai', 'Assistant grading', 'Write your answers now and export them for feedback.'))),
  el('div', { class: 'actions' },
    button('Start 20-minute session', null, 'primary', { type: 'submit', disabled: !hasCards }),
    !hasCards && el('span', { class: 'small muted' }, stats?.nextDueAt
      ? 'Next scheduled card ' + dateTime.format(new Date(stats.nextDueAt))
      : 'No cards available right now.')));
  renderPage(el('section', { class: 'page review-page' },
    title('Review', 'Up to 20 minutes of practice. Finish whenever you’re ready.'),
    el('ul', { class: 'review-queue', 'aria-label': 'Review queue' },
      measures.map(([count, label]) => (count || label !== 'revisit') &&
        el('li', {}, el('strong', {}, count), ' ' + label))),
    stats?.pending > 0 && el('p', { class: 'small muted' },
      el('a', { href: '#insights/history' }, plural(stats.pending, 'answer') + ' awaiting grades')),
    sessionForm));
}

function renderFinished(session) {
  const canImport = session.mode === 'ai' && session.answers > 0 && session.graded < session.answers;
  const section = el('section', { class: 'page review-page' },
    title('Session complete', plural(session.answers, 'answer') + ' · ' + plural(session.edits, 'edit')),
    el('div', { class: 'surface panel stack' },
      el('h2', {}, 'Session notes'),
      canImport && el('p', { class: 'muted' }, 'Paste the session Markdown into chat for a short refresher and a few retries. Your assistant can apply the grades when you finish.'),
      endLinks(session),
      canImport && gradeForm(session),
      session.feedback && el('div', { class: 'history-note' }, prose(session.feedback)),
      el('div', { class: 'actions' }, button('Back to review', () => {
        state.review = null;
        openView();
      }, 'subtle'))));
  section.querySelector('h1').setAttribute('tabindex', '-1');
  renderPage(section);
}

function updateReview({ focus = true } = {}) {
  if (state.view !== 'review') return;
  renderReview();
  if (focus) {
    const heading = workspace.querySelector('[data-focus-prompt], h1[tabindex="-1"]');
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: 'nearest' });
  }
}

function runAction(action, changes = {}) {
  const current = state.review;
  if (!current || current.session.endedAt) return;
  const card = current.next;
  const needsCard = !['end', 'undo'].includes(action);
  if (needsCard && !card) return;
  const payload = needsCard
    ? { action, cardId: card.id, revision: card.revision, presentationId: card.presentationId, ...changes }
    : { action };
  return perform(async () => {
    state.review = await api(sessionPath(current.session.id, '/action'), payload);
    if (action === 'edit') {
      state.editDrafts.delete(current.session.id + '/' + card.id);
      setNotice('Edit saved to session notes.');
    }
    if (action === 'suspend') setNotice('Card suspended. You can resume it from the Library.');
    if (action === 'keywords') setNotice('Key phrases updated for future reviews.');
    if (card && ['reveal', 'advance', 'rate', 'suspend', 'skip'].includes(action)) {
      state.responseDrafts.delete(current.session.id + '/' + card.id);
    }
    updateReview({ focus: action !== 'keywords' });
    if (action === 'keywords') workspace.querySelector('#keyword-editor summary')?.focus({ preventScroll: true });
  });
}

function endSession() {
  const current = state.review;
  if (current?.next) {
    const draftKey = current.session.id + '/' + current.next.id;
    const hasDraft = state.responseDrafts.get(draftKey)?.trim() || state.editDrafts.get(draftKey)?.trim();
    if (hasDraft && !window.confirm('This card has unsaved text. End the session anyway?')) return;
  }
  runAction('end');
}

function editForm(session, card) {
  const draftKey = session.id + '/' + card.id;
  const field = el('textarea', {
    rows: 3, name: 'edit', required: true, maxlength: 8000,
    placeholder: 'Describe what you want to change and where it belongs.',
    onInput: event => {
      field.setCustomValidity('');
      state.editDrafts.set(draftKey, event.target.value);
    },
  }, state.editDrafts.get(draftKey) ?? '');
  const details = el('details', { class: 'editor', id: 'card-editor' },
    el('summary', { 'aria-keyshortcuts': 'E' }, 'Suggest an edit ', el('kbd', { 'aria-hidden': true }, 'E')),
    el('form', {
      class: 'stack',
      onSubmit: event => {
        event.preventDefault();
        const text = field.value.trim();
        if (text) runAction('edit', { text });
        else {
          field.setCustomValidity('Enter the change you want to make.');
          field.reportValidity();
        }
      },
    },
    el('label', {}, 'Edit for Brain or the shadow brain', field),
    el('div', { class: 'actions' }, button('Save edit', null, '', { type: 'submit' }))));
  details.addEventListener('toggle', () => {
    if (details.open) field.focus();
  });
  return details;
}

function revealForm(session, card) {
  if (session.mode === 'self') {
    return button([el('span', {}, 'Reveal answer'), el('kbd', { 'aria-hidden': true }, 'Space')],
      () => runAction('reveal'), 'primary', { 'aria-keyshortcuts': 'Space' });
  }
  const draftKey = session.id + '/' + card.id;
  const answer = el('textarea', {
    name: 'response', rows: 5, required: true, maxlength: 8000,
    onInput: event => {
      answer.setCustomValidity('');
      state.responseDrafts.set(draftKey, event.target.value);
    },
    placeholder: 'Answer in your own words.',
  }, state.responseDrafts.get(draftKey) ?? '');
  return el('form', {
    class: 'stack response-form',
    onSubmit: event => {
      event.preventDefault();
      const response = answer.value.trim();
      if (response) runAction('reveal', { response });
      else {
        answer.setCustomValidity('Enter an answer or skip this card.');
        answer.reportValidity();
      }
    },
  },
  el('label', {}, 'Your answer', answer),
  el('div', { class: 'actions' }, button('Save and reveal', null, 'primary', { type: 'submit' })));
}

function ratingButtons() {
  const choices = [
    [-1, 'Missed', 'Couldn’t recall it'],
    [0, 'Partial', 'Got the core idea'],
    [1, 'Got it', 'Recalled it fully'],
  ];
  return el('div', { class: 'grade-grid', role: 'group', 'aria-label': 'Rate your recall' }, choices.map(([value, label, description], i) =>
    button(el('strong', {}, label + ' · ' + (value === 1 ? '+1' : value)),
      () => runAction('rate', { rating: value }), 'grade-button', {
        'aria-keyshortcuts': String(i + 1),
        title: description + ' (shortcut ' + (i + 1) + ')',
      })));
}

function recallPoints(points, phrases = [], selectable = false) {
  return points?.length
    ? el('section', {},
      el('h3', {}, 'What to recall'),
      el('ul', { class: 'recall-points' }, points.map(point =>
        el('li', { 'data-keyword-source': selectable }, inlineProse(point, phrases)))))
    : null;
}

function normalizePhrase(value) {
  return value.replace(/\s+/g, ' ').trim();
}

function keywordEditor(phrases) {
  const field = el('input', {
    id: 'keyword-phrase', type: 'text', maxlength: 60, required: true,
    'aria-label': 'Key phrase', placeholder: 'Highlight or type words from the answer',
    onInput: () => field.setCustomValidity(''),
  });
  const chips = phrases.map((phrase, index) =>
    el('li', { class: 'keyword-chip' }, phrase,
      button('×', () => runAction('keywords', { keywords: phrases.filter((_, i) => i !== index) }),
        'keyword-remove', { 'aria-label': 'Remove key phrase ' + phrase })));
  return el('details', { class: 'keyword-editor', id: 'keyword-editor', open: phrases.length > 0 },
    el('summary', {}, 'Key phrases' + (phrases.length ? ' (' + phrases.length + ')' : '')),
    phrases.length > 0 && el('ul', { class: 'keyword-chips', 'aria-label': 'Saved key phrases' }, chips),
    phrases.length < 4
      ? el('form', {
        class: 'keyword-form',
        onSubmit: event => {
          event.preventDefault();
          const phrase = normalizePhrase(field.value);
          if (!phrase || phrases.some(saved => saved.toLowerCase() === phrase.toLowerCase())) {
            field.setCustomValidity(phrase ? 'This phrase is already saved.' : 'Select or type a key phrase.');
            field.reportValidity();
          } else {
            runAction('keywords', { keywords: [...phrases, phrase] });
          }
        },
      }, field, button('Save phrase', null, '', { type: 'submit' }))
      : el('p', { class: 'small muted' }, 'Remove a phrase to add another.'),
    el('p', { class: 'small muted' }, 'Save only essential ideas. They count from the next review.'));
}

document.addEventListener('selectionchange', () => {
  const editor = workspace.querySelector('#keyword-editor');
  const field = editor?.querySelector('#keyword-phrase');
  const selection = window.getSelection();
  if (!field || !selection || selection.isCollapsed || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  const source = range.startContainer.parentElement?.closest('[data-keyword-source]');
  if (!source || !workspace.contains(source) || !source.contains(range.endContainer)) return;
  const phrase = normalizePhrase(selection.toString());
  if (!phrase || phrase.length > 60) return;
  editor.open = true;
  field.value = phrase;
  field.setCustomValidity('');
});

function renderActive(session, card) {
  const revealed = card != null && typeof card.answer === 'string';
  const header = el('header', { class: 'session-header' },
    el('div', {}, el('h1', {}, 'Review session'),
      el('p', { class: 'session-mode' }, modeLabel(session.mode) + ' · ' + plural(session.answers, 'answer'))),
    el('time', { class: 'timer', id: 'session-clock', 'aria-label': 'Time remaining' }, '00:00'));
  const timer = el('progress', { class: 'timer-progress', id: 'session-progress', 'aria-label': 'Review time elapsed', value: 0, max: 1 });
  const tools = el('div', { class: 'review-meta' },
    el('div', { class: 'actions' },
      card && !(revealed && session.mode === 'ai') && button('Skip today', () => runAction('skip'), 'subtle inline'),
      card && button('Suspend card', () => runAction('suspend'), 'subtle inline danger'),
      session.canUndo && button('Undo', () => runAction('undo'), 'subtle inline')),
    button('End session', endSession, 'subtle inline'));
  const page = el('section', { class: 'page review-page' }, header, timer);

  if (!card) {
    page.append(el('article', { class: 'surface review-card stack' },
      el('h2', { tabindex: '-1', 'data-focus-prompt': true }, 'You’re caught up'),
      el('p', { class: 'muted' }, 'There are no eligible cards right now.'),
      el('div', { class: 'actions' },
        button('Finish session', endSession, 'primary'),
        button('Check again', () => perform(async () => {
          state.review = await api(sessionPath(session.id));
          updateReview();
        })))));
    if (session.canUndo) {
      page.append(el('div', { class: 'review-meta' }, button('Undo', () => runAction('undo'), 'subtle inline')));
    }
  } else {
    const body = el('article', { class: 'surface review-card' },
      el('p', { class: 'eyebrow' }, kindLabel(card.kind) +
        ({ new: ' · New', due: ' · Due', familiar: ' · Revisit' }[card.queue] ?? '')),
      el('h2', { class: 'card-question', tabindex: '-1', 'data-focus-prompt': !revealed }, card.prompt));
    if (revealed) {
      const phrases = card.keywords ?? [];
      body.append(el('div', { class: 'card-answer stack' },
        el('hr', { class: 'rule' }),
        el('section', {},
          el('h3', { tabindex: '-1', 'data-focus-prompt': true }, 'Answer'),
          prose(card.answer, phrases, true)),
        recallPoints(card.rubric, phrases, true),
        keywordEditor(phrases),
        card.response && el('details', { class: 'saved-response' }, el('summary', {}, 'Your saved answer'), prose(card.response)),
        card.linked && el('p', { class: 'small muted' }, 'Linked to a recent review'),
        session.mode === 'ai'
          ? el('div', { class: 'actions' }, button('Next card', () => runAction('advance'), 'primary'))
          : ratingButtons()));
    } else {
      body.append(revealForm(session, card));
    }
    page.append(body, tools, editForm(session, card));
  }
  renderPage(page);
  tickClock();
}

function renderReview() {
  const { session, next } = state.review ?? {};
  if (!session) renderLanding();
  else if (session.endedAt) renderFinished(session);
  else renderActive(session, next);
}

function tickClock() {
  const session = state.review?.session;
  const display = document.querySelector('#session-clock');
  if (!display || !session || session.endedAt) return;
  const start = new Date(session.startedAt).getTime();
  const end = new Date(session.endsAt).getTime();
  const ms = Math.max(0, Math.min(end - start, end - Date.now() - state.clockOffset));
  const seconds = Math.ceil(ms / 1000);
  display.textContent = String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0');
  document.querySelector('#session-progress').value = Math.max(0, Math.min(1, 1 - ms / (end - start)));
  if (ms <= 0 && state.expiryCheck !== session.id && !state.busy) {
    state.expiryCheck = session.id;
    perform(async () => {
      try {
        state.review = await api(sessionPath(session.id));
        if (!state.review.session.endedAt) {
          state.review = await api(sessionPath(session.id, '/action'), { action: 'end' });
        }
        updateReview();
      } catch (error) {
        window.setTimeout(() => {
          if (state.expiryCheck === session.id) state.expiryCheck = null;
        }, 10000);
        throw error;
      }
    });
  }
}

function installLibrary(data) {
  state.library = data.cards;
  state.cardsById = new Map(data.cards.map(card => [card.id, card]));
  state.linksTo = new Map();
  for (const card of data.cards) {
    for (const [relation, target] of card.links) {
      if (!state.linksTo.has(target)) state.linksTo.set(target, []);
      state.linksTo.get(target).push([relation, card.id]);
    }
  }
}

function cardLinks(card) {
  const seen = new Set();
  const captions = {
    requires: ['Builds on', 'Supports'],
    applies: ['Applies to', 'Applied by'],
    contrasts: ['Contrasts with', 'Contrasts with'],
    related: ['Related', 'Related'],
  };
  return [card.links, state.linksTo.get(card.id) ?? []].flatMap((edges, side) => edges.flatMap(([relation, id]) => {
    const peer = state.cardsById.get(id);
    const label = captions[relation]?.[side] ?? relation;
    const key = id + '/' + label;
    if (!peer || seen.has(key)) return [];
    seen.add(key);
    return [{ label, peer }];
  }));
}

function openCard(id) {
  state.selected = id;
  if (state.view === 'library') window.history.replaceState(null, '', '#library/' + encodeURIComponent(id));
  paintLibraryLists({ preserveSelection: true });
  const heading = document.querySelector('#selected-card-title');
  heading?.focus({ preventScroll: true });
  if (matchMedia('(max-width: 700px)').matches) heading?.scrollIntoView({ block: 'center' });
}

function detailFor(card) {
  if (!card) return el('p', { class: 'empty' }, 'Select a card to read it and explore its links.');
  const connections = cardLinks(card);
  return el('article', { class: 'surface panel library-detail stack' },
    el('div', { class: 'actions' },
      el('span', { class: 'kind' }, kindLabel(card.kind)),
      card.suspended && el('span', { class: 'kind' }, 'Suspended'),
      card.status === 'reference' && el('span', { class: 'kind' }, 'Reference only')),
    el('h2', { id: 'selected-card-title', tabindex: '-1' }, card.title),
    el('ul', { class: 'tags', 'aria-label': 'Topics' }, card.topics.map(topic => el('li', {}, topicLabel(topic)))),
    el('section', {}, el('h3', {}, 'Prompt'), prose(card.prompt)),
    el('section', {}, el('h3', {}, 'Answer'), prose(card.answer)),
    recallPoints(card.rubric),
    el('section', {}, el('h3', {}, 'Concept links'),
      connections.length
        ? el('div', { class: 'map' },
          el('div', { class: 'map-node' }, card.title),
          el('ul', { class: 'connections' }, connections.map(({ label, peer }) => el('li', {},
            button(peer.title, () => openCard(peer.id), '', { 'aria-label': label + ' · ' + peer.title }),
            el('span', { class: 'edge-label' }, label)))))
        : el('p', { class: 'muted small' }, 'No concept links yet.'),
      el('div', { class: 'actions' },
        link('Open in Network', '#network/' + encodeURIComponent(card.id), 'subtle inline'))),
    el('p', { class: 'small muted' }, 'Brain source · ' + card.source.replaceAll('-', ' ')),
    card.readings?.length > 0 && el('section', {},
      el('h3', {}, 'Readings'),
      el('ul', { class: 'reading-section-list' }, card.readings.map(item =>
        el('li', {}, el('a', { href: readingLink(item.id) }, item.title))))),
    card.suspended && el('div', { class: 'actions' }, button('Resume card', () => perform(async () => {
      await api('/api/cards/' + encodeURIComponent(card.id) + '/resume', {});
      installLibrary(await api('/api/library'));
      if (state.view === 'library') openCard(card.id);
      setNotice('Card resumed.');
    }), 'primary')));
}

function paintLibraryLists({ preserveSelection = false } = {}) {
  const results = document.querySelector('#library-results');
  const detail = document.querySelector('#library-detail');
  if (!results || !detail) return;
  const { query, topic, kind } = state.filters;
  const words = query.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean);
  const matches = state.library.filter(card => {
    if (kind === 'suspended' && !card.suspended) return false;
    if (kind === 'reference' && card.status !== 'reference') return false;
    if ((kind === 'fact' || kind === 'understanding') && card.kind !== kind) return false;
    if (topic && !card.topics.some(candidate => candidate === topic || candidate.startsWith(topic + '/'))) return false;
    const haystack = [card.title, card.prompt, card.answer, ...card.topics].join(' ').toLocaleLowerCase();
    return words.every(word => haystack.includes(word));
  });
  if (!preserveSelection && !matches.some(card => card.id === state.selected)) state.selected = matches[0]?.id ?? null;
  const active = state.cardsById.get(state.selected);
  results.replaceChildren(...(matches.length ? matches.map(card => el('li', {},
    el('button', { type: 'button', onClick: () => openCard(card.id), 'aria-current': card.id === state.selected ? 'true' : null },
      el('strong', {}, card.title),
      el('small', {}, kindLabel(card.kind) + (card.suspended ? ' · Suspended' : card.status === 'reference' ? ' · Reference only' : '')))))
    : [el('li', { class: 'empty' }, 'No matching cards.')]));
  document.querySelector('#results-summary').textContent = plural(matches.length, 'card');
  detail.replaceChildren(detailFor(active));
}

function renderLibrary() {
  const topics = new Set();
  for (const card of state.library) {
    for (const topic of card.topics) {
      const parts = topic.split('/');
      for (let depth = 1; depth <= parts.length; depth++) topics.add(parts.slice(0, depth).join('/'));
    }
  }
  const options = (values, selected) => values.map(([value, label]) => el('option', { value, selected: value === selected }, label));
  const search = el('input', {
    type: 'search', name: 'query', value: state.filters.query, placeholder: 'Find a concept',
    onInput: event => { state.filters.query = event.target.value; paintLibraryLists(); },
  });
  const family = el('select', {
    name: 'topic',
    onChange: event => { state.filters.topic = event.target.value; paintLibraryLists(); },
  }, options([['', 'All topics'], ...[...topics].sort().map(topic => [topic, topicLabel(topic)])], state.filters.topic));
  const kind = el('select', {
    name: 'kind',
    onChange: event => { state.filters.kind = event.target.value; paintLibraryLists(); },
  }, options([['', 'All cards'], ['fact', 'Facts'], ['understanding', 'Understandings'], ['suspended', 'Suspended'], ['reference', 'Reference only']], state.filters.kind));
  renderPage(el('section', { class: 'page' }, title('Library', 'Browse your cards and follow the links between ideas.'),
    el('div', { class: 'library-layout' },
      el('div', { class: 'surface library-list' },
        el('div', { class: 'filters' },
          el('label', {}, 'Search cards', search),
          el('div', { class: 'filter-pair' }, el('label', {}, 'Topic', family), el('label', {}, 'Type', kind))),
        el('p', { class: 'results-summary', id: 'results-summary', role: 'status' }),
        el('ul', { class: 'results', id: 'library-results' })),
      el('div', { id: 'library-detail' }))));
  paintLibraryLists();
}

function readingForm(sections, item) {
  const linked = new Set(item?.notes ?? []);
  const noteTitles = new Map(sections.map(section => [section.anchor, section.title]));
  const selectedNotes = el('ul', { class: 'reading-section-list', 'aria-label': 'Selected Brain sections' });
  const picker = el('select', { name: 'section' });
  function renderPicker() {
    selectedNotes.replaceChildren(...[...linked].map(anchor => el('li', {},
      noteTitles.get(anchor) ?? 'Missing section · ' + anchor, ' ',
      button('Remove', () => { linked.delete(anchor); renderPicker(); }, 'subtle inline',
        { 'aria-label': 'Remove ' + (noteTitles.get(anchor) ?? anchor) }))));
    picker.replaceChildren(el('option', { value: '' }, 'Choose a Brain section'),
      ...sections.filter(section => !linked.has(section.anchor)).map(section =>
        el('option', { value: section.anchor }, '\u00a0\u00a0'.repeat(section.level - 2) + section.title)));
  }
  renderPicker();
  const chain = el('div', { class: 'reading-section-picker' },
    el('label', {}, 'Link a Brain section', picker),
    button('Link section', () => {
      if (picker.value) {
        linked.add(picker.value);
        renderPicker();
        picker.focus();
      }
    }));
  const choices = (values, current) => el('select', {},
    values.map(([value, label]) => el('option', { value, selected: value === current }, label)));
  const name = el('input', { type: 'text', maxlength: 240, value: item?.title ?? '' });
  const format = choices([['', 'Detect from link'], ['website', 'Website'], ['pdf', 'PDF']], item?.format ?? '');
  const status = choices([['planned', 'Planned'], ['read', 'Read']], item?.status ?? 'planned');
  const url = el('input', { type: 'text', inputmode: 'url', autocomplete: 'url', spellcheck: 'false',
    id: item ? null : 'quick-reading-url', 'aria-label': item ? null : 'Reading link',
    maxlength: 3000, value: item?.url ?? '', placeholder: item ? 'https://…' : 'Paste a reading link' });
  const topics = el('input', { type: 'text', maxlength: 2020, value: item?.topics.join(', ') ?? '',
    placeholder: 'genomics/chromatin, machine-learning/attention' });
  const optional = el('div', { class: 'stack reading-options' },
    el('label', {}, 'Title', name),
    el('div', { class: 'reading-fields' }, el('label', {}, 'Format', format), el('label', {}, 'Status', status)),
    el('label', {}, 'Topic tags', topics),
    chain, selectedNotes);
  for (const field of [url, name]) {
    field.addEventListener('input', () => url.setCustomValidity(''));
  }
  return el('form', {
    class: item ? 'stack' : 'reading-intake',
    onSubmit: event => {
      event.preventDefault();
      const sourceUrl = url.value.trim();
      const title = name.value.trim();
      if (!sourceUrl && !title) {
        url.setCustomValidity(item ? 'Enter a title or a source link.' : 'Paste a link, or enter a title under Optional details.');
        url.reportValidity();
        return;
      }
      const tags = topics.value.split(',').map(topic => topic.trim().toLowerCase()).filter(Boolean);
      const notes = [...linked];
      const route = state.navigation;
      perform(async () => {
        const fields = item ? {
          version: item.version, title, url: sourceUrl, topics: tags, notes, status: status.value,
          format: format.value || null,
        } : {
          ...(sourceUrl ? { url: sourceUrl } : {}), ...(title ? { title } : {}),
          ...(format.value ? { format: format.value } : {}),
          ...(status.value === 'read' ? { status: 'read' } : {}),
          ...(tags.length ? { topics: tags } : {}), ...(notes.length ? { notes } : {}),
        };
        const saved = await api(readingPath(item?.id), fields);
        if (state.view !== 'readings' || route !== state.navigation) return;
        if (item) setNotice('Reading updated.');
        await openView({ keepNotice: Boolean(item) });
        if (!item && state.view === 'readings') {
          const statusLine = document.querySelector('#reading-capture-status');
          if (statusLine) statusLine.textContent = saved.status === 'read' ? 'Added to Read.' : 'Added to Planned.';
          document.querySelector('#quick-reading-url')?.focus();
        }
      });
    },
  },
  item ? [
    el('label', {}, 'Source link', url), optional,
    el('div', { class: 'actions' }, button('Save changes', null, 'primary', { type: 'submit' })),
  ] : [
    el('div', { class: 'reading-composer' }, url, button('Add reading', null, 'primary', { type: 'submit' })),
    el('details', { class: 'reading-extra' }, el('summary', {}, 'Optional details'), optional),
    el('p', { id: 'reading-capture-status', class: 'small muted reading-capture-status', role: 'status' }),
  ]);
}

function readingNotes(item, sections) {
  const byAnchor = new Map(sections.map(section => [section.anchor, section.title]));
  return el('section', { class: 'reading-notes' }, el('h2', {}, 'Your notes'),
    item.notes.length ? item.notes.map(anchor => {
      const content = el('div', { class: 'reading-note-copy' });
      let fetched = false;
      let loading = false;
      return el('details', {
        onToggle: async event => {
          if (!event.currentTarget.open || fetched || loading) return;
          loading = true;
          content.textContent = 'Opening notes…';
          try {
            const note = await api('/api/notes/' + encodeURIComponent(anchor));
            content.replaceChildren(note.markdown ? prose(note.markdown) : 'This section has no notes yet.');
            fetched = true;
          } catch (error) {
            content.textContent = error.message;
          } finally {
            loading = false;
          }
        },
      }, el('summary', {}, byAnchor.get(anchor) ?? 'Missing section · ' + anchor), content);
    }) : el('p', { class: 'muted' }, 'Link a Brain section to open your notes here.'));
}

function readingDetail(item, sections) {
  const target = item.status === 'planned' ? 'read' : 'planned';
  return el('section', { class: 'page reading-page stack' },
    el('div', { class: 'actions' }, link('All readings', '#readings', 'subtle')),
    title(item.title, [item.status === 'planned' ? 'Planned' : 'Read', item.format === 'pdf' ? 'PDF' : 'Website',
      ...(item.needsTags ? ['Tags pending'] : [])].join(' · ')),
    el('div', { class: 'actions' },
      item.url && link('Open source', item.url, '', { target: '_blank', rel: 'noopener noreferrer' }),
      button(target === 'read' ? 'Mark as read' : 'Move to planned', () => perform(async () => {
        await api(readingPath(item.id), { version: item.version, status: target });
        setNotice(target === 'read' ? 'Marked as read.' : 'Moved to planned.');
        if (state.view === 'readings' && location.hash === readingLink(item.id)) {
          await openView({ keepNotice: true });
        }
      }))),
    item.topics.length > 0 && el('ul', { class: 'tags', 'aria-label': 'Topics' },
      item.topics.map(topic => el('li', {}, topicLabel(topic)))),
    el('div', { class: 'surface panel' }, readingNotes(item, sections)),
    el('details', { class: 'surface panel stack' }, el('summary', {}, 'Edit reading'), readingForm(sections, item)));
}

function renderReadings({ items, sections }, selected) {
  const item = selected && items.find(candidate => candidate.id === selected);
  if (item) {
    renderPage(readingDetail(item, sections));
    return;
  }
  const pending = items.filter(reading => reading.needsTags).length;
  const group = (status, name) => {
    const matches = items.filter(candidate => candidate.status === status);
    return el('section', { class: 'surface panel stack' },
      el('h2', {}, name),
      matches.length ? el('ul', { class: 'reading-list' }, matches.map(reading =>
        el('li', { class: 'reading-row' },
          el('div', { class: 'reading-body' },
            el('a', { href: readingLink(reading.id) }, reading.title),
            el('p', { class: 'small muted' },
              [reading.format === 'pdf' ? 'PDF' : 'Website',
                ...(reading.needsTags ? ['Tags pending'] : []),
                ...(reading.notes.length ? [plural(reading.notes.length, 'note section')] : [])].join(' · ')),
            reading.topics.length > 0 && el('ul', { class: 'tags', 'aria-label': 'Topics' },
              reading.topics.map(topic => el('li', {}, topicLabel(topic))))))))
        : el('p', { class: 'muted' }, status === 'planned' ? 'No planned readings yet.' : 'No finished readings yet.'));
  };
  renderPage(el('section', { class: 'page reading-page stack' },
    title('Readings'),
    selected && el('p', { role: 'status', class: 'muted' }, 'That reading is no longer on the list.'),
    readingForm(sections),
    pending > 0 && el('div', { class: 'reading-inbox-row' },
      el('p', { class: 'muted small' }, plural(pending, 'reading') + ' waiting for tags in your next session export.'),
      link('Download inbox', '/api/readings/inbox', 'subtle inline', { download: true })),
    group('planned', 'Planned'), group('read', 'Read')));
}

function gradeForm(session) {
  const field = el('textarea', {
    name: 'markdown', required: true, rows: 5, maxlength: 1000000,
    placeholder: 'Paste the Markdown containing the memory-grades block.',
  });
  return el('details', { class: 'grade-import' },
    el('summary', {}, 'Import assistant grades'),
    el('form', {
      class: 'stack',
      onSubmit: event => {
        event.preventDefault();
        perform(async () => {
          const result = await api(sessionPath(session.id, '/grades'), { markdown: field.value });
          if (state.review?.session?.id === session.id) state.review = result;
          await openView({ keepNotice: true });
          setNotice('Grades imported and review schedules updated.');
        });
      },
    },
    el('label', {}, 'Assistant’s grade report', field),
    el('div', { class: 'actions' }, button('Apply grades', null, 'primary', { type: 'submit' }))));
}

const percent = probability => Number.isFinite(probability) ? Math.round(probability * 100) + '%' : '—';
const number = value => Number.isFinite(value) ? new Intl.NumberFormat().format(value) : '—';
const seconds = value => Number.isFinite(value) ? Math.round(value) + ' sec' : '—';
const minutes = value => Number.isFinite(value) ? Math.round(value) + ' min' : '—';
const shortDay = day => new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
  .format(new Date(day + 'T00:00:00Z'));

function insightMetrics(items) {
  return el('dl', { class: 'insight-metrics' }, items.map(([label, value]) =>
    el('div', {}, el('dt', {}, label), el('dd', {}, value))));
}

function insightSection(heading, ...content) {
  return el('section', { class: 'insight-section' }, el('h2', {}, heading), ...content);
}

function insightTable(label, headings, rows) {
  return el('table', { class: 'calibration', 'aria-label': label },
    el('thead', {}, el('tr', {}, headings.map(heading => el('th', { scope: 'col' }, heading)))),
    el('tbody', {}, rows.map(([row, ...entries]) => el('tr', {},
      el('th', { scope: 'row' }, row), ...entries.map(value => el('td', {}, value))))));
}

function activityFigure(activity) {
  const days = activity.slice(-90);
  if (!days.some(day => day.answers > 0 || day.minutes > 0)) return null;
  const max = Math.max(1, ...days.map(day => day.answers));
  const bars = days.map(day => {
    const bar = el('span', { class: 'activity-bar' + (day.answers ? '' : ' is-empty'),
      title: shortDay(day.day) + ' · ' + plural(day.answers, 'answer') + ' · ' + day.reviews + ' graded' });
    bar.style.setProperty('--bar-height', Math.round(day.answers / max * 100) + '%');
    return bar;
  });
  return insightSection('Daily activity',
    activity.length > days.length && el('p', { class: 'small muted' }, 'Showing the latest 90 days.'),
    el('figure', { class: 'activity-chart', 'aria-label': 'Recorded answers by day' },
      el('div', { class: 'activity-bars', 'aria-hidden': 'true' }, bars),
      el('figcaption', { class: 'activity-labels' },
        el('span', {}, shortDay(days[0].day)), el('span', {}, shortDay(days.at(-1).day)))),
    el('details', { id: 'daily-totals' }, el('summary', {}, 'Daily totals'),
      insightTable('Daily review totals', ['Day', 'Answers recorded', 'Graded', 'Session time'],
        days.filter(day => day.answers || day.minutes).map(day =>
          [shortDay(day.day), number(day.answers), number(day.reviews), minutes(day.minutes)]))));
}

function overviewInsights({ workload, schedule, activity, kinds, trouble, practiceDays }) {
  return el('div', {},
    insightSection('Review activity',
      insightMetrics([
        ['Answers recorded', number(workload.answers)],
        ['Graded reviews', number(workload.reviews)],
        ['Full recall', formatPercent(workload.fullRecall, workload.reviews)],
        ['Cards with grades', number(workload.studiedCards) + ' / ' + number(workload.activeCards)],
      ]),
      (workload.answers > 0 || workload.sessionMinutes > 0) && el('p', { class: 'small muted' },
          minutes(workload.sessionMinutes) + ' of session time' +
          (workload.medianResponseSeconds == null ? '' : ' · ' + seconds(workload.medianResponseSeconds) +
            ' median to reveal' + (workload.responseSamples ? ' (n=' + workload.responseSamples + ')' : '')) +
          (workload.reviews ? ' · ' + plural(workload.lapses, 'spaced miss', 'spaced misses') : '')),
      workload.reviews === 0 && el('p', { class: 'muted insights-copy' },
        'Recall metrics appear after answers are graded.'),
      practiceDays > 0 && el('p', { class: 'small muted' },
        plural(practiceDays, 'day') + ' with graded practice over the last 28 days · ' +
        (practiceDays / 4).toFixed(1) + ' days per week')),
    insightSection('Queue',
      el('ul', { class: 'insight-inline' },
        Object.entries({ 'due today': schedule.dueToday, overdue: schedule.overdue, new: schedule.newCards,
          'ready to revisit': schedule.familiar, 'seen recently': schedule.waiting,
          'following prerequisites': schedule.locked, 'awaiting grades': workload.pending, suspended: schedule.suspended })
          .map(([label, value]) => el('li', {}, el('strong', {}, number(value)), ' ' + label))),
      schedule.medianStabilityDays != null && el('p', { class: 'small muted' },
        'Median FSRS stability: ' + number(Math.round(schedule.medianStabilityDays * 10) / 10) +
        ' days. Stability is the estimated time until retrieval probability reaches 90%.')),
    activityFigure(activity),
    kinds.some(kind => kind.count) && insightSection('Recall by card type',
      insightTable('Recall by card type', ['Type', 'Core recall', 'Full recall', 'Median to reveal', 'Reviews'],
        kinds.map(kind => [kindLabel(kind.kind), formatPercent(kind.retrieved, kind.count),
          formatPercent(kind.fullRecall, kind.count), seconds(kind.medianResponseSeconds), number(kind.count)]))),
    trouble.length > 0 && insightSection('Cards worth revisiting',
      el('ul', { class: 'insight-list' }, trouble.map(card =>
        el('li', {},
          el('a', { href: '#library/' + encodeURIComponent(card.id) }, card.title),
          el('p', {}, plural(card.misses, 'miss', 'misses') + ' · ' + plural(card.partial, 'partial recall') +
            ' across ' + plural(card.count, 'review')))))),
    insightSection('Context for AI explanations',
      el('p', { class: 'muted insights-copy' }, 'Share what you’ve recalled and where you could use more background.'),
      el('div', { class: 'actions' }, link('Download AI context', '/api/context', '', { download: true }))));
}

function calibrationPlot(bins) {
  const canvas = el('canvas', { width: 1120, height: 560, 'aria-hidden': 'true' });
  const figure = el('figure', { class: 'chart-frame' }, canvas, el('figcaption', {},
    'Each dot is one populated forecast band. The diagonal marks equal forecast and observed recall.'));
  requestAnimationFrame(() => {
    if (!canvas.isConnected) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const palette = getComputedStyle(document.documentElement);
    const ink = palette.getPropertyValue('--ink').trim();
    const muted = palette.getPropertyValue('--subtle').trim();
    const grid = palette.getPropertyValue('--line').trim();
    ctx.scale(2, 2);
    const x = p => 66 + p * 462;
    const y = p => 225 - p * 201;
    ctx.font = '12px system-ui, sans-serif';
    for (const tick of [0, 0.25, 0.5, 0.75, 1]) {
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(x(0), y(tick));
      ctx.lineTo(x(1), y(tick));
      ctx.stroke();
      ctx.fillStyle = muted;
      ctx.textAlign = 'right';
      ctx.fillText(percent(tick), x(0) - 6, y(tick) + 4);
      ctx.textAlign = 'center';
      ctx.fillText(percent(tick), x(tick), y(0) + 17);
    }
    ctx.strokeStyle = muted;
    ctx.setLineDash([4, 5]);
    ctx.beginPath();
    ctx.moveTo(x(0), y(0));
    ctx.lineTo(x(1), y(1));
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = ink;
    bins.filter(bin => bin.count && Number.isFinite(bin.predicted) && Number.isFinite(bin.observed)).forEach(bin => {
      ctx.beginPath();
      ctx.arc(x(bin.predicted), y(bin.observed), Math.min(8, 4 + Math.log10(bin.count)), 0, 2 * Math.PI);
      ctx.fill();
    });
    ctx.fillStyle = muted;
    ctx.textAlign = 'left';
    ctx.fillText('Observed core recall', x(0), 13);
    ctx.textAlign = 'center';
    ctx.fillText('FSRS forecast', x(0.5), 266);
  });
  return figure;
}

function calibrationInsights({ calibration, kinds, linked, personalization }) {
  const { count, brier, bias, bins, byKind } = calibration;
  const gap = value => Number.isFinite(value)
    ? (value > 0 ? '+' : '') + (100 * value).toFixed(1) + ' pp' : '—';
  const score = value => Number.isFinite(value) ? value.toFixed(3) : '—';
  const byGap = kinds.flatMap(kind => kind.intervals.filter(item => item.count).map(item =>
    [kindLabel(kind.kind), item.label, formatPercent(item.retrieved, item.count),
      formatPercent(item.fullRecall, item.count), number(item.count)]));
  return el('div', {},
    insightSection('Personalized spacing',
      el('p', { class: 'muted insights-copy' }, personalization.personalized
        ? 'Brain adjusts intervals toward ' + percent(personalization.target) +
          ' core recall. The current FSRS scheduling target is ' + percent(personalization.fsrsTarget) + '.'
        : 'Brain uses standard FSRS spacing while it collects spaced, graded reviews.'),
      el('p', { class: 'small muted' },
        plural(personalization.samples, 'qualifying review') + ' across ' + plural(personalization.cards, 'card') +
        ' in the last 120 days. Personalization starts at 30 reviews across at least 10 cards.')),
    insightSection('Forecast calibration',
      el('p', { class: 'muted insights-copy' },
        'Compares the FSRS estimate saved before each rating with core recall on reviews at least a day apart.'),
      count ? insightMetrics([['Forecasts', number(count)], ['Brier score', score(brier)], ['Observed minus forecast', gap(bias)]])
        : el('p', { class: 'empty' }, 'Calibration starts after you review cards at least a day apart.'),
      count > 0 && calibrationPlot(bins),
      count > 0 && insightTable('Forecast calibration by probability band',
        ['Forecast band', 'Mean forecast', 'Observed recall', 'Reviews'],
        bins.map(bin => [bin.label, percent(bin.predicted), percent(bin.observed), number(bin.count)])),
      count > 0 && el('p', { class: 'small muted insights-copy' },
        'The Brier score is the mean squared probability error. Lower is better. Bands with few reviews can shift quickly.')),
    byKind?.some(kind => kind.count) && insightSection('Calibration by card type',
      insightTable('Calibration by card type', ['Type', 'Brier score', 'Observed minus forecast', 'Forecasts'],
        byKind.map(kind => [kindLabel(kind.kind), score(kind.brier), gap(kind.bias), number(kind.count)]))),
    insightSection('Recall by time since last review',
      byGap.length ? insightTable('Recall by time since last review',
        ['Type', 'Elapsed time', 'Core recall', 'Full recall', 'Reviews'], byGap)
        : el('p', { class: 'empty' }, 'Repeat a card to see recall by elapsed time.'),
      el('p', { class: 'small muted insights-copy' },
        'Core recall includes partial and full answers. Full recall counts +1 only. The schedule influences which gaps get measured.')),
    linked?.some(group => group.count) && insightSection('Linked follow-ups',
      insightTable('Recall on linked and other prompts', ['Prompt', 'Core recall', 'Full recall', 'Reviews'],
        linked.map(group => [group.label, formatPercent(group.retrieved, group.count),
          formatPercent(group.fullRecall, group.count), number(group.count)])),
      el('p', { class: 'small muted insights-copy' },
        'These are comparisons of the cards you happened to see. Earlier questions, topic, and difficulty can all affect recall.')));
}

function historyItem(session) {
  const ungraded = session.mode === 'ai' ? session.answers - session.graded : 0;
  return el('li', {},
    el('div', { class: 'history-line' },
      el('time', { datetime: session.startedAt }, dateTime.format(new Date(session.startedAt))),
      el('span', { class: 'small muted' }, modeLabel(session.mode) + ' · ' + plural(session.answers, 'answer')),
      ungraded > 0 && el('span', { class: 'tag' }, plural(ungraded, 'answer') + ' to grade')),
    endLinks(session),
    session.feedback && el('div', { class: 'history-note' }, prose(session.feedback)),
    ungraded > 0 && gradeForm(session));
}

const insightsPath = () => '/api/insights?period=' + encodeURIComponent(state.insightsPeriod);
const insightsSnapshot = data => JSON.stringify({ ...data, asOf: undefined });

function insightsReport(data, tab) {
  return el('div', { id: 'insights-report', 'data-tab': tab },
    tab === 'calibration' ? calibrationInsights(data) : overviewInsights(data));
}

async function refreshInsights() {
  const report = workspace.querySelector('#insights-report');
  if (document.hidden || !report || state.busy || state.insightsRefreshing) return;
  state.insightsRefreshing = true;
  try {
    const data = await api(insightsPath());
    if (!report.isConnected || state.busy) return;
    const snapshot = insightsSnapshot(data);
    if (snapshot === state.insightsSnapshot) return;
    const current = document.activeElement;
    const href = report.contains(current) ? current.getAttribute('href') : null;
    const oldDetails = report.querySelector('#daily-totals');
    const nextReport = insightsReport(data, report.dataset.tab);
    const newDetails = nextReport.querySelector('#daily-totals');
    if (oldDetails && newDetails) newDetails.open = oldDetails.open;
    report.replaceWith(nextReport);
    if (current === oldDetails?.querySelector('summary')) newDetails?.querySelector('summary').focus({ preventScroll: true });
    if (href) [...nextReport.querySelectorAll('a')].find(link => link.getAttribute('href') === href)?.focus({ preventScroll: true });
    state.insightsSnapshot = snapshot;
  } catch {
    // Keep the last successful report visible during a temporary disconnect.
  } finally {
    state.insightsRefreshing = false;
  }
}

function renderInsights(data, sessions, current) {
  const choices = [['', 'Overview'], ['calibration', 'Calibration'], ['history', 'Sessions']];
  const tab = choices.some(([id]) => id === current) ? current : '';
  const tabs = el('nav', { class: 'insights-tabs', 'aria-label': 'Insights views' }, choices.map(([id, label]) =>
    el('a', { href: '#insights' + (id ? '/' + id : ''), 'aria-current': id === tab ? 'page' : null }, label)));
  const period = tab !== 'history' && el('div', { class: 'insights-period' },
    el('select', { 'aria-label': 'Review period', onChange: event => {
      state.insightsPeriod = event.target.value;
      openView();
    } }, [['30', 'Last 30 days'], ['90', 'Last 90 days'], ['all', 'All time']].map(([value, label]) =>
      el('option', { value, selected: state.insightsPeriod === value }, label))));
  const content = tab === 'history' ? insightSection('Past sessions', sessions.length
      ? el('ul', { class: 'history' }, sessions.map(historyItem))
      : el('p', { class: 'empty' }, 'Finished sessions will appear here.')) : insightsReport(data, tab);
  state.insightsSnapshot = insightsSnapshot(data);
  renderPage(el('section', { class: 'page insights-page' },
    el('div', { class: 'insights-header' }, title('Insights', 'Your recall, review time, and schedule.'), period),
    tabs, content));
}

function activeView() {
  const hash = location.hash.slice(1).split('/')[0];
  return views.has(hash) ? hash : 'review';
}

async function openView({ keepNotice = false } = {}) {
  const view = activeView();
  state.view = view;
  const route = ++state.navigation;
  if (!keepNotice) setNotice();
  document.title = 'Brain · ' + view[0].toUpperCase() + view.slice(1);
  for (const nav of document.querySelectorAll('[data-view]')) {
    if (nav.dataset.view === view) nav.setAttribute('aria-current', 'page');
    else nav.removeAttribute('aria-current');
  }
  renderPage(el('div', { class: 'loading' }, 'Loading ' + view + '…'));
  try {
    const selection = location.hash.slice(1).split('/')[1] ?? '';
    if (view === 'readings') {
      const data = await api('/api/readings');
      if (route !== state.navigation) return;
      renderReadings(data, selection);
      return;
    }
    if (view === 'insights') {
      const [data, overview] = await Promise.all([
        api(insightsPath()),
        api('/api/overview'),
      ]);
      if (route !== state.navigation) return;
      renderInsights(data, overview.pastSessions, selection);
      return;
    }
    if (view === 'network') {
      const data = await api('/api/library');
      if (route !== state.navigation) return;
      renderPage(renderNetwork(data.cards, decodeURIComponent(selection)));
      return;
    }
    if (view === 'library') {
      const data = await api('/api/library');
      if (route !== state.navigation) return;
      installLibrary(data);
      const id = decodeURIComponent(selection);
      if (id && state.cardsById.has(id)) {
        state.selected = id;
        state.filters = { query: '', topic: '', kind: '' };
      }
      renderLibrary();
      return;
    }
    const overview = await api('/api/overview');
    if (route !== state.navigation) return;
    state.overview = overview;
    const knownActive = state.review?.session && !state.review.session.endedAt ? state.review.session : null;
    const session = overview.activeSession ?? knownActive;
    if (session) {
      const review = await api(sessionPath(session.id));
      if (route !== state.navigation) return;
      state.review = review;
    } else if (!state.review?.session.endedAt) {
      state.review = null;
    }
    renderReview();
  } catch (error) {
    if (route !== state.navigation) return;
    setNotice(error.message || 'Couldn’t reach the local app.', true);
    renderPage(el('div', { class: 'page' }, button('Try again', () => openView(), 'primary')));
  }
}

document.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.repeat || event.ctrlKey || event.metaKey || event.altKey || state.busy) return;
  if (event.target.closest?.('a, button, input, textarea, select, summary, [contenteditable]')) return;
  if (state.view !== 'review' || state.review?.session.endedAt || !state.review?.next) return;
  const card = state.review.next;
  const revealed = typeof card.answer === 'string';
  if (event.key === ' ' && !revealed && state.review.session.mode === 'self') {
    event.preventDefault();
    runAction('reveal');
  } else if (revealed && state.review.session.mode === 'self' && /^[123]$/.test(event.key)) {
    event.preventDefault();
    runAction('rate', { rating: Number(event.key) - 2 });
  } else if (event.key.toLowerCase() === 'e') {
    event.preventDefault();
    const editor = document.querySelector('#card-editor');
    if (editor) {
      editor.open = true;
      editor.querySelector('textarea').focus();
    }
  }
});

document.querySelector('.skip-link').addEventListener('click', event => {
  event.preventDefault();
  document.querySelector('#main').focus();
});
window.addEventListener('hashchange', () => openView());
document.addEventListener('visibilitychange', refreshInsights);
window.setInterval(tickClock, 1000);
window.setInterval(refreshInsights, 15_000);
openView();
