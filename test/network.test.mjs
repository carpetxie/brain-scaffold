import assert from 'node:assert/strict';
import test from 'node:test';
import { buildNetwork, networkScope, searchNetwork } from '../public/network.js';

const card = (id, links = []) => ({ id, title: id, links, topics: [], kind: 'fact' });

test('network counts symmetric links once and retains the direction of prerequisite and application edges', () => {
  const network = buildNetwork([
    card('a', [['related', 'b'], ['requires', 'b'], ['requires', 'b'], ['related', 'missing']]),
    card('b', [['related', 'a'], ['applies', 'a'], ['contrasts', 'c']]),
    card('c', [['contrasts', 'b'], ['related', 'c']]),
  ]);
  assert.deepEqual(network.edges, [
    { relation: 'related', from: 'a', to: 'b' },
    { relation: 'requires', from: 'a', to: 'b' },
    { relation: 'applies', from: 'b', to: 'a' },
    { relation: 'contrasts', from: 'b', to: 'c' },
  ]);
  assert.equal(network.adjacent.get('a').length, 3);
  assert.equal(network.adjacent.get('b').length, 4);
});

test('filtering counts only visible edges and distinguishes linked groups from isolated cards', () => {
  const network = buildNetwork([
    card('a', [['related', 'b']]),
    card('b', [['requires', 'c']]),
    card('c'),
    card('d', [['applies', 'e']]),
    card('e'),
    card('z'),
  ]);
  const all = networkScope(network, ['a', 'b', 'c', 'd', 'e', 'z']);
  assert.equal(all.groups, 2);
  assert.equal(all.isolated, 1);
  assert.equal(all.edges.length, 3);
  const filtered = networkScope(network, ['a', 'c', 'd', 'e']);
  assert.deepEqual(filtered.edges, [{ relation: 'applies', from: 'd', to: 'e' }]);
  assert.equal(filtered.groups, 1);
  assert.equal(filtered.isolated, 2);
  assert.deepEqual([...filtered.neighbors.get('a')], []);
  assert.deepEqual([...filtered.neighbors.get('e')], ['d']);
});

test('network search prioritizes exact and prefix titles within the active topic scope', () => {
  const network = buildNetwork([
    { ...card('antibodies', [['related', 'exact'], ['related', 'prefix'], ['related', 'metadata']]),
      title: 'Antibodies and antigens', topics: ['biology/immunity'] },
    { ...card('metadata'), title: 'A glossary', topics: ['biology/immunity/antigen'] },
    { ...card('prefix'), title: 'Antigen families', topics: ['biology/genomics'] },
    { ...card('exact'), title: 'Antigen', topics: ['biology/immunity'] },
  ]);
  assert.deepEqual(searchNetwork(network, '  ANTIGEN '), ['exact', 'prefix', 'antibodies', 'metadata']);
  assert.deepEqual(searchNetwork(network, 'antigen', 'biology/immunity'), ['exact', 'antibodies', 'metadata']);
  assert.deepEqual(searchNetwork(network, 'families antigen'), ['prefix']);
  assert.deepEqual(searchNetwork(network, 'missing'), []);
});
