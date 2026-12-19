const symmetricRelations = new Set(['related', 'contrasts']);
const relationLabels = new Map([
  ['requires', ['Builds on', 'Supports']],
  ['applies', ['Applies to', 'Applied by']],
  ['contrasts', ['Contrasts with', 'Contrasts with']],
  ['related', ['Related', 'Related']],
]);

export function buildNetwork(cards) {
  const byId = new Map(cards.map(card => [card.id, card]));
  const adjacent = new Map([...byId.keys()].map(id => [id, []]));
  const byEdge = new Map();
  for (const card of byId.values()) {
    for (const [relation, target] of card.links) {
      if (target === card.id || !byId.has(target)) continue;
      const pair = [card.id, target];
      if (symmetricRelations.has(relation)) pair.sort();
      const [from, to] = pair;
      const key = JSON.stringify([relation, from, to]);
      if (byEdge.has(key)) continue;
      const edge = { relation, from, to };
      byEdge.set(key, edge);
      adjacent.get(from).push(edge);
      adjacent.get(to).push(edge);
    }
  }
  return { byId, adjacent, edges: [...byEdge.values()] };
}

function peerOf(edge, id) {
  return edge.from === id ? edge.to : edge.from;
}

export function networkScope(network, ids) {
  const included = new Set(ids);
  const edges = network.edges.filter(edge => included.has(edge.from) && included.has(edge.to));
  const neighbors = new Map(ids.map(id => [id, new Set()]));
  for (const edge of edges) {
    neighbors.get(edge.from).add(edge.to);
    neighbors.get(edge.to).add(edge.from);
  }
  const seen = new Set();
  let groups = 0;
  let isolated = 0;
  for (const id of ids) {
    if (neighbors.get(id).size === 0) {
      isolated++;
      continue;
    }
    if (seen.has(id)) continue;
    groups++;
    const pending = [id];
    seen.add(id);
    while (pending.length) {
      for (const peer of neighbors.get(pending.pop())) {
        if (!seen.has(peer)) {
          seen.add(peer);
          pending.push(peer);
        }
      }
    }
  }
  return { ids, edges, neighbors, groups, isolated };
}

function compareCards(network, a, b) {
  return network.byId.get(a).title.localeCompare(network.byId.get(b).title) || a.localeCompare(b);
}

export function searchNetwork(network, query, topic = '') {
  const term = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const words = term.split(' ').filter(Boolean);
  const matches = [];
  for (const card of network.byId.values()) {
    if (topic && !card.topics.some(path => path === topic || path.startsWith(topic + '/'))) continue;
    const title = card.title.toLowerCase().trim().replace(/\s+/g, ' ');
    const haystack = [title, ...card.topics, card.id].join(' ').toLowerCase();
    if (!words.every(word => haystack.includes(word))) continue;
    const rank = !term || title === term ? 0 : title.startsWith(term) ? 1 :
      words.every(word => title.includes(word)) ? 2 : 3;
    matches.push({ id: card.id, rank });
  }
  return matches.sort((a, b) => a.rank - b.rank || compareCards(network, a.id, b.id)).map(match => match.id);
}

function element(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value != null) node.setAttribute(name, value);
  }
  node.append(...children);
  return node;
}

function action(text, handler, attributes = {}) {
  const node = element('button', { type: 'button', ...attributes }, text);
  node.addEventListener('click', handler);
  return node;
}

const kindName = kind => kind === 'fact' ? 'Fact' : 'Understanding';
const topicName = topic => topic.split('/').map(part =>
  part.replaceAll('-', ' ').replace(/^./, letter => letter.toUpperCase())).join(' / ');
const count = (number, noun) => number + ' ' + noun + (number === 1 ? '' : 's');
const family = card => card.topics[0]?.split('/')[0] ?? 'other';
const tau = 2 * Math.PI;
const goldenAngle = Math.PI * (3 - Math.sqrt(5));

function clusteredPositions(network, ids, width, height) {
  const families = new Map();
  const positions = new Map();
  const labels = [];
  for (const id of ids) {
    const root = family(network.byId.get(id));
    if (!families.has(root)) families.set(root, []);
    families.get(root).push(id);
  }
  const clusters = [...families].sort((a, b) => a[0].localeCompare(b[0]));
  clusters.forEach(([root, members], index) => {
    const single = clusters.length === 1;
    const angle = index * tau / clusters.length - Math.PI / 2;
    const x = width / 2 + (single ? 0 : Math.cos(angle) * width * .29);
    const y = height / 2 + (single ? 0 : Math.sin(angle) * height * .28);
    const spread = Math.min(8.2 * Math.sqrt(members.length), width * (single ? .33 : .15), height * (single ? .34 : .14));
    members.forEach((id, order) => {
      const distance = spread * Math.sqrt(order / Math.max(1, members.length - 1));
      positions.set(id, {
        x: x + Math.cos(order * goldenAngle) * distance,
        y: y + Math.sin(order * goldenAngle) * distance,
      });
    });
    if (width >= 400 && clusters.length <= 8) {
      labels.push({ text: topicName(root), x, y: Math.min(height - 12, y + spread + 15) });
    }
  });
  return { positions, labels };
}

function neighborhoodPositions(network, ids, focus, width, height) {
  const positions = new Map([[focus, { x: width / 2, y: height / 2 }]]);
  const labels = [];
  const neighbors = ids.filter(id => id !== focus);
  neighbors.forEach((id, index) => {
    const inner = neighbors.length > 16 && index % 2;
    const angle = index * tau / neighbors.length - Math.PI / 2;
    const span = inner ? .65 : 1;
    const x = width / 2 + Math.cos(angle) * width * .35 * span;
    const y = height / 2 + Math.sin(angle) * height * .32 * span;
    positions.set(id, { x, y });
    if (width >= 400 && neighbors.length <= 8) {
      const title = network.byId.get(id).title;
      const limit = Math.floor(width / 23);
      labels.push({
        text: title.length > limit ? title.slice(0, limit - 1) + '…' : title,
        x, y: y + 16,
      });
    }
  });
  return { positions, labels };
}

export function renderNetwork(cards, initialId) {
  const network = buildNetwork(cards);
  const byTitle = (a, b) => compareCards(network, a, b);
  const labels = new Set();
  for (const card of network.byId.values()) {
    for (const topic of card.topics) {
      const parts = topic.split('/');
      for (let depth = 1; depth <= parts.length; depth++) labels.add(parts.slice(0, depth).join('/'));
    }
  }
  const counts = element('p', { class: 'network-counts', role: 'status' });
  const graphHint = element('figcaption', { class: 'network-caption' });
  const detail = element('section', { class: 'network-detail', 'aria-label': 'Card connections' });
  const canvas = element('canvas', {
    class: 'network-canvas', role: 'img', 'aria-label': 'Concept map',
  }, 'Use the card list and connection links to explore the same concepts.');
  const indexLabel = element('summary');
  const indexItems = element('ul', { class: 'network-index-list' });
  const index = element('details', { class: 'network-index' }, indexLabel, indexItems);
  const query = element('input', { type: 'search', placeholder: 'Find a card', 'aria-label': 'Find a card' });
  const topic = element('select', { 'aria-label': 'Filter network by topic' },
    element('option', { value: '' }, 'All topics'),
    ...[...labels].sort().map(value => element('option', { value }, topicName(value))));
  const graph = element('figure', { class: 'network-figure' }, canvas, graphHint);
  const mostConnected = ids => ids.reduce((top, id) => {
    return top && network.adjacent.get(top).length >= network.adjacent.get(id).length ? top : id;
  }, undefined);
  let scope;
  let selected = network.byId.has(initialId) ? initialId : undefined;
  let focused = !!selected;
  let plotted = new Map();
  let hover;

  const showAll = action('Whole graph', () => {
    if (selected && !scope.neighbors.has(selected)) {
      query.value = '';
      topic.value = '';
      focused = false;
      filterCards(selected);
    } else {
      setFocus(false);
    }
  }, { class: 'network-view-button' });
  const showNeighbors = action('Neighborhood', () => setFocus(true), { class: 'network-view-button' });
  const views = element('div', { class: 'network-views', role: 'group', 'aria-label': 'Map view' }, showAll, showNeighbors);

  function draw() {
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const pixelWidth = Math.round(width * ratio);
    const pixelHeight = Math.round(height * ratio);
    if (canvas.width !== pixelWidth) canvas.width = pixelWidth;
    if (canvas.height !== pixelHeight) canvas.height = pixelHeight;
    const context = canvas.getContext('2d');
    if (!context) return;
    const palette = getComputedStyle(canvas);
    const ink = palette.getPropertyValue('--ink').trim();
    const subtle = palette.getPropertyValue('--subtle').trim();
    const fill = palette.getPropertyValue('--fill').trim();
    context.setTransform(ratio, 0, 0, ratio, 0, 0);
    context.clearRect(0, 0, width, height);
    const direct = network.adjacent.get(selected) ?? [];
    const nearby = new Set(direct.map(edge => peerOf(edge, selected)));
    const ids = focused && selected ? [selected, ...[...nearby].sort(byTitle)] : scope.ids;
    const edges = focused && selected ? direct : scope.edges;
    const layout = focused && selected
      ? neighborhoodPositions(network, ids, selected, width, height)
      : clusteredPositions(network, ids, width, height);
    plotted = layout.positions;
    for (const edge of edges) {
      const from = plotted.get(edge.from);
      const to = plotted.get(edge.to);
      if (!from || !to) continue;
      const highlighted = edge.from === selected || edge.to === selected;
      context.strokeStyle = subtle;
      context.lineWidth = highlighted ? 1.35 : .7;
      context.globalAlpha = highlighted ? .76 : .28;
      context.beginPath();
      context.moveTo(from.x, from.y);
      context.lineTo(to.x, to.y);
      context.stroke();
    }
    const drawOrder = ids.filter(id => id !== selected);
    if (ids.includes(selected)) drawOrder.push(selected);
    for (const id of drawOrder) {
      const { x, y } = plotted.get(id);
      const isSelected = id === selected;
      const emphasized = isSelected || id === hover || nearby.has(id);
      const radius = isSelected ? 6.5 : focused ? 4.6 : emphasized ? 4 : 2.5;
      const fact = network.byId.get(id).kind === 'fact';
      context.globalAlpha = emphasized || focused ? 1 : .62;
      context.strokeStyle = isSelected ? ink : subtle;
      context.fillStyle = fact && !isSelected ? fill : context.strokeStyle;
      context.lineWidth = isSelected ? 1.4 : 1;
      context.beginPath();
      context.arc(x, y, radius, 0, tau);
      context.fill();
      context.stroke();
      if (isSelected || id === hover) {
        context.globalAlpha = .5;
        context.beginPath();
        context.arc(x, y, radius + 3, 0, tau);
        context.stroke();
      }
    }
    context.globalAlpha = 1;
    context.fillStyle = subtle;
    context.font = '500 12px system-ui, sans-serif';
    context.textAlign = 'center';
    for (const label of layout.labels) {
      context.fillText(label.text, label.x, label.y, Math.min(width * .26, 145));
    }
  }

  function setFocus(value) {
    focused = !!selected && value;
    showAll.setAttribute('aria-pressed', String(!focused));
    showNeighbors.setAttribute('aria-pressed', String(focused));
    showNeighbors.disabled = !selected;
    canvas.setAttribute('aria-label', focused && selected
      ? 'Direct connections for ' + network.byId.get(selected).title
      : 'Whole concept map, positioned by each card’s first topic');
    graphHint.textContent = focused
      ? 'Direct links, including connections across topics.'
      : 'Grouped by first topic. Select a dot or a card in the list.';
    draw();
  }

  function renderDetail() {
    const card = network.byId.get(selected);
    if (!card) {
      detail.replaceChildren(element('p', { class: 'network-muted' }, 'No matching cards.'));
      return;
    }
    const edges = [...network.adjacent.get(selected)].sort((a, b) =>
      byTitle(peerOf(a, selected), peerOf(b, selected)));
    const statuses = [kindName(card.kind)];
    if (card.suspended) statuses.push('Suspended');
    else if (card.status === 'reference') statuses.push('Reference');
    detail.replaceChildren(
      element('p', { class: 'network-muted network-kicker' }, statuses.join(' · ')),
      element('h2', { class: 'network-card-title', tabindex: '-1' }, card.title),
      element('p', { class: 'network-muted network-card-topics' }, card.topics.map(topicName).join(' · ')),
      element('a', { href: '#library/' + encodeURIComponent(card.id), class: 'button network-open-card' }, 'Open card'),
      element('h3', {}, 'Direct links'),
      edges.length
        ? element('ul', { class: 'network-peer-list' }, ...edges.map(edge => {
          const peer = network.byId.get(peerOf(edge, card.id));
          const label = relationLabels.get(edge.relation)?.[edge.from === card.id ? 0 : 1] ?? edge.relation;
          const button = action(peer.title, () => choose(peer.id, true),
            { 'aria-label': label + ': ' + peer.title, class: 'network-peer-button' });
          return element('li', {}, element('span', { class: 'network-relation' }, label), button);
        }))
        : element('p', { class: 'network-muted' }, 'This card has no direct links.'));
  }

  function renderIndex() {
    indexLabel.textContent = 'Cards (' + scope.ids.length + ')';
    indexItems.replaceChildren(...scope.ids.map(id => element('li', {},
      action(network.byId.get(id).title, () => choose(id, true), {
        class: 'network-index-button',
        'aria-current': id === selected ? 'true' : null,
      }))));
  }

  function renderSelection() {
    renderDetail();
    renderIndex();
    setFocus(focused && !!selected);
  }

  function filterCards(preferred) {
    const searching = !!query.value.trim();
    const ids = searchNetwork(network, query.value, topic.value);
    scope = networkScope(network, ids);
    selected = searching ? ids[0] : ids.includes(preferred) ? preferred : mostConnected(ids);
    hover = undefined;
    if (searching) index.open = true;
    counts.textContent = [
      count(ids.length, 'card'), count(scope.edges.length, 'link'), count(scope.groups, 'linked group'),
      ...(scope.isolated ? [scope.isolated + ' unlinked'] : []),
    ].join(' · ');
    renderSelection();
  }

  function choose(id, moveFocus = false) {
    if (!network.byId.has(id)) return;
    if (!focused && !scope.neighbors.has(id)) {
      query.value = '';
      topic.value = '';
      filterCards(id);
    } else {
      selected = id;
      renderSelection();
    }
    if (moveFocus) {
      const heading = detail.querySelector('h2');
      heading?.focus({ preventScroll: true });
      heading?.scrollIntoView({ block: 'nearest' });
    }
  }

  function nearPointer(event) {
    const bounds = canvas.getBoundingClientRect();
    let nearest;
    let distance = event.pointerType === 'touch' ? 18 : 11;
    for (const [id, point] of plotted) {
      const gap = Math.hypot(point.x - (event.clientX - bounds.left), point.y - (event.clientY - bounds.top));
      if (gap < distance) {
        distance = gap;
        nearest = id;
      }
    }
    return nearest;
  }

  canvas.addEventListener('pointermove', event => {
    const id = nearPointer(event);
    if (id === hover) return;
    hover = id;
    canvas.toggleAttribute('data-over-node', !!id);
    canvas.title = network.byId.get(id)?.title ?? '';
    draw();
  });
  canvas.addEventListener('pointerleave', () => {
    hover = undefined;
    canvas.removeAttribute('data-over-node');
    canvas.title = '';
    draw();
  });
  canvas.addEventListener('click', event => {
    const id = nearPointer(event);
    if (id) choose(id);
  });
  query.addEventListener('input', () => filterCards(selected));
  query.addEventListener('keydown', event => {
    if (event.key === 'Enter' && selected) choose(selected, true);
  });
  topic.addEventListener('change', () => filterCards(selected));

  const page = element('section', { class: 'page network-page', 'aria-labelledby': 'network-title' },
    element('header', { class: 'page-title' }, element('h1', { id: 'network-title' }, 'Network')),
    element('div', { class: 'network-toolbar' }, query, topic),
    counts,
    views,
    element('div', { class: 'network-layout' }, graph, detail),
    index);
  filterCards(selected);
  const appearance = window.matchMedia('(prefers-color-scheme: dark)');
  function refresh() {
    if (page.isConnected) draw();
    else {
      observer.disconnect();
      appearance.removeEventListener('change', refresh);
    }
  }
  const observer = new ResizeObserver(refresh);
  observer.observe(canvas);
  appearance.addEventListener('change', refresh);
  return page;
}
