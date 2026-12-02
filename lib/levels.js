'use strict';
// Server-side knowledge about the rooms. The room maps are read from the SAME levels.js the browser uses (single source of truth).
// From each map we derive a physical lower bound for the time a room can take: shortest walkable route start -> key -> exit
// (portals are free teleports, every non-wall tile counts as walkable, i.e. the most generous route) divided by a speed
// the hero can never exceed on average. A completion faster than that bound cannot be real.
const fs = require('fs'), path = require('path'), vm = require('vm');

const TS = 32;                 // tile size (px), same as game.js
const MAX_SPEED = 165;         // px/s: walk speed 110 + gravity push 55 (belts are covered by the safety factor)
const SAFETY = 0.8;            // corner cutting / belts / rounding
const SLACK = 48;              // pickup radius of the key (18) + exit trigger radius (30)

function loadLevels() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'levels.js'), 'utf8');
  const ctx = {}; vm.createContext(ctx);
  vm.runInContext(src + '\n;this.__LEVELS=LEVELS;', ctx, { timeout: 1000 });
  return ctx.__LEVELS;
}

function find(g, ch) { const o = []; g.forEach((row, y) => { for (let x = 0; x < row.length; x++) if (row[x] === ch) o.push([x, y]); }); return o; }

// Dijkstra over tiles (8 directions); portal Q <-> R is a zero-cost edge. Returns a function dist(a,b) in px.
function pathPx(g, from, to) {
  const H = g.length, W = g[0].length, key = (x, y) => y * W + x, INF = 1e9, dist = new Float64Array(W * H).fill(INF);
  const q = find(g, 'Q')[0], r = find(g, 'R')[0], portal = q && r ? new Map([[key(...q), r], [key(...r), q]]) : new Map();
  const heap = [[0, from[0], from[1]]]; dist[key(from[0], from[1])] = 0;
  const pop = () => { let b = 0; for (let i = 1; i < heap.length; i++) if (heap[i][0] < heap[b][0]) b = i; return heap.splice(b, 1)[0]; };
  while (heap.length) {
    const [d, x, y] = pop(); if (d > dist[key(x, y)]) continue;
    if (x === to[0] && y === to[1]) return d;
    const nxt = [];
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue; const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= W || ny >= H || g[ny][nx] === '#') continue;
      nxt.push([nx, ny, d + (dx && dy ? TS * Math.SQRT2 : TS)]);
    }
    const p = portal.get(key(x, y)); if (p) nxt.push([p[0], p[1], d]);
    for (const [nx, ny, nd] of nxt) if (nd < dist[key(nx, ny)]) { dist[key(nx, ny)] = nd; heap.push([nd, nx, ny]); }
  }
  return INF;
}

function analyse(L) {
  const g = L.m, W = g[0].length, P = find(g, 'P')[0], K = find(g, 'K')[0], E = find(g, 'E')[0];
  let px = 0;
  if (P && E) px = K ? pathPx(g, P, K) + pathPx(g, K, E) : pathPx(g, P, E);
  if (!isFinite(px) || px >= 1e9) px = 0;               // unreachable on paper (dynamic walls): fall back to the global minimum
  return { width: W, minMs: Math.max(0, Math.floor(((px - SLACK) * SAFETY / MAX_SPEED) * 1000)) };
}

let cache = null;
function levels() {
  if (!cache) { const L = loadLevels(); cache = L.map(analyse); }
  return cache;
}
module.exports = {
  count: () => levels().length,
  minMs: (room) => (levels()[room - 1] || { minMs: 0 }).minMs,
  width: (room) => (levels()[room - 1] || { width: 15 }).width,
  // Score of one room from the server-verified time only (no attempts / coins / secrets: those are not verifiable).
  roomScore: (room, ms) => 1000 + Math.max(0, Math.round(600 - (ms / 1000) * 4 * 15 / module.exports.width(room)))
};
