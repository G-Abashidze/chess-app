/* Chess engine Web Worker: wraps the WebAssembly build of the C++ engine.
 *
 * IN : {type:'newgame'}
 *      {type:'go', id, startFen, moves:[uci], multipv?, movetime?, depth?, book?}
 *      {type:'stop'}
 * OUT: {type:'ready'}
 *      {type:'info', id, depth, seldepth, nodes, nps, time, lines:[{multipv, cp, mate, pv:[uci]}]}
 *      {type:'bestmove', id, move, book, depth, cp, mate, pv:[uci]}
 *      {type:'error', id?, message}
 *
 * The search is synchronous, so 'stop' / a new 'go' are only seen between
 * depth iterations. Scores are relative to the side to move.
 */
'use strict';
importScripts('engine.js');

var api = null;
var queue = [];          // commands received before the module was ready
var pendingGo = null;    // latest 'go' waiting for the running search to finish
var stopRequested = false;
var searching = false;

ChessEngine({
  print: function () {},
  printErr: function (t) { console.warn('[engine]', t); },
  locateFile: function (f) { return f; }
}).then(function (M) {
  api = {
    init: M.cwrap('engine_init', null, ['number']),
    newGame: M.cwrap('engine_new_game', null, []),
    setPosition: M.cwrap('engine_set_position', 'number', ['string', 'string']),
    bookMove: M.cwrap('engine_book_move', 'string', []),
    iterate: M.cwrap('engine_iterate', 'string', ['number', 'number', 'number'])
  };
  api.init(32);
  postMessage({ type: 'ready' });
  var q = queue; queue = [];
  q.forEach(handle);
}).catch(function (e) {
  postMessage({ type: 'error', message: 'Engine failed to load: ' + (e && e.message ? e.message : e) });
});

onmessage = function (ev) {
  if (!api) { queue.push(ev.data); return; }
  handle(ev.data);
};

function handle(msg) {
  if (!msg || !msg.type) return;
  if (msg.type === 'stop') { stopRequested = true; pendingGo = null; return; }
  if (msg.type === 'newgame') { if (!searching) api.newGame(); return; }
  if (msg.type === 'go') {
    if (searching) { pendingGo = msg; stopRequested = true; return; }
    run(msg);
  }
}

// Yield to the event loop so queued messages (stop / go) get delivered.
var channel = new MessageChannel();
var yieldResolve = null;
channel.port1.onmessage = function () { var r = yieldResolve; yieldResolve = null; if (r) r(); };
function yieldToEvents() {
  return new Promise(function (resolve) { yieldResolve = resolve; channel.port2.postMessage(0); });
}

function now() { return performance.now(); }

async function run(msg) {
  searching = true;
  stopRequested = false;
  var id = msg.id;
  try {
    var n = api.setPosition(msg.startFen, (msg.moves || []).join(' '));
    if (n < 0) {
      postMessage({ type: 'error', id: id, message: 'Invalid position' });
      postMessage({ type: 'bestmove', id: id, move: null, book: false, depth: 0, cp: null, mate: null, pv: [] });
      return;
    }
    if (n === 0) {   // checkmate or stalemate
      postMessage({ type: 'bestmove', id: id, move: null, book: false, depth: 0, cp: null, mate: null, pv: [] });
      return;
    }
    if (msg.book) {
      var bm = api.bookMove();
      if (bm) {
        postMessage({ type: 'bestmove', id: id, move: bm, book: true, depth: 0, cp: null, mate: null, pv: [bm] });
        return;
      }
    }

    var multipv = Math.max(1, Math.min(8, msg.multipv | 0 || 1));
    var maxDepth = Math.max(1, Math.min(100, msg.depth | 0 || 64));
    var movetime = msg.movetime > 0 ? msg.movetime : 0;
    var start = now();
    var best = null;         // last result that has lines
    var bestDepth = 0;

    for (var d = 1; d <= maxDepth; d++) {
      var left = 0;
      if (movetime) {
        left = Math.floor(movetime - (now() - start));
        if (left <= 1) break;
      }
      var r = JSON.parse(api.iterate(d, multipv, left));
      var elapsed = now() - start;
      if (r.lines.length) {
        best = r;
        if (r.done) bestDepth = d;
      }
      if (r.done && r.lines.length) {
        postMessage({
          type: 'info', id: id, depth: d, seldepth: r.seldepth, nodes: r.nodes,
          nps: Math.round(r.nodes / Math.max(elapsed, 1) * 1000), time: Math.round(elapsed),
          lines: r.lines.map(function (l, i) {
            return { multipv: i + 1, cp: l.cp, mate: l.mate, pv: l.pv ? l.pv.split(' ') : [] };
          })
        });
      }
      if (!r.done) break;
      // Timed search: stop when the next iteration is unlikely to finish,
      // when there is only one legal move, or when a short mate is proven.
      if (movetime) {
        if (elapsed > movetime * 0.92) break;
        if (n === 1 && d >= 4) break;
        if (r.lines[0].mate !== null && d >= Math.abs(r.lines[0].mate) * 2 + 4) break;
      } else if (r.lines[0].mate !== null && multipv === 1 && d >= Math.abs(r.lines[0].mate) * 2 + 12) {
        break;
      }
      await yieldToEvents();
      if (stopRequested) break;
    }

    var line = best && best.lines[0];
    var pv = line && line.pv ? line.pv.split(' ') : [];
    postMessage({
      type: 'bestmove', id: id, move: pv.length ? pv[0] : null, book: false, depth: bestDepth,
      cp: line ? line.cp : null, mate: line ? line.mate : null, pv: pv
    });
  } catch (e) {
    postMessage({ type: 'error', id: id, message: String(e && e.message ? e.message : e) });
    postMessage({ type: 'bestmove', id: id, move: null, book: false, depth: 0, cp: null, mate: null, pv: [] });
  } finally {
    searching = false;
    stopRequested = false;
    if (pendingGo) { var next = pendingGo; pendingGo = null; run(next); }
  }
}
