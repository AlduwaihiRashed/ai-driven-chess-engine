/* Chess analysis GUI — frontend logic. */
"use strict";

const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";
const FILES = "abcdefgh";

// ---------------------------------------------------------------- state
const state = {
  startFen: START_FEN,
  moves: [],          // uci strings, full line
  ply: 0,             // how many moves of `moves` are on the viewed board
  fen: START_FEN,     // fen of viewed position
  legal: [],          // legal uci moves in viewed position
  sans: [],           // san for every move in `moves`
  lastMove: null,     // [from, to] square names
  checkSquare: null,
  turn: "white",
  flipped: false,
  selected: null,     // selected square name
  engine: "stockfish",
  lines: [],          // current engine lines
  chat: [],           // [{role, content}]
  shapes: [],         // [{from, to, color}] — from===to means circle
};

const $ = (id) => document.getElementById(id);
const boardEl = $("board");
const statusEl = $("status");

// ---------------------------------------------------------------- helpers
function pieceAt(fen, square) {
  // returns e.g. "wK" or null
  const rows = fen.split(" ")[0].split("/");
  const file = FILES.indexOf(square[0]);
  const rank = 8 - Number(square[1]); // row index from top
  let col = 0;
  for (const ch of rows[rank]) {
    if (/\d/.test(ch)) {
      col += Number(ch);
    } else {
      if (col === file) {
        const color = ch === ch.toUpperCase() ? "w" : "b";
        return color + ch.toUpperCase();
      }
      col++;
    }
    if (col > file) break;
  }
  return null;
}

function squaresInRenderOrder() {
  const sqs = [];
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const file = state.flipped ? 7 - f : f;
      const rank = state.flipped ? r + 1 : 8 - r;
      sqs.push(FILES[file] + rank);
    }
  }
  return sqs;
}

function setStatus(text, isError = false) {
  statusEl.textContent = text || "";
  statusEl.className = "status" + (isError ? " error" : "");
}

// ---------------------------------------------------------------- server sync
async function syncState() {
  const resp = await fetch("/api/state", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ start_fen: state.startFen, moves: state.moves, ply: state.ply }),
  });
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    setStatus(err.error || "server error", true);
    return false;
  }
  const data = await resp.json();
  state.fen = data.fen;
  state.legal = data.legal;
  state.sans = data.sans;
  state.ply = data.ply;
  state.lastMove = data.last_move;
  state.checkSquare = data.check_square;
  state.turn = data.turn;
  state.selected = null;
  state.shapes = [];
  renderShapes();
  if (data.game_over) setStatus(`Game over: ${data.result}`);
  else setStatus(`${state.turn === "white" ? "White" : "Black"} to move`);
  renderBoard();
  renderMoves();
  requestAnalysis();
  return true;
}

// ---------------------------------------------------------------- board render
function renderBoard() {
  boardEl.innerHTML = "";
  const targets = new Set(
    state.selected
      ? state.legal.filter((m) => m.startsWith(state.selected)).map((m) => m.slice(2, 4))
      : []
  );
  for (const sq of squaresInRenderOrder()) {
    const file = FILES.indexOf(sq[0]);
    const rank = Number(sq[1]);
    const div = document.createElement("div");
    div.className = "square " + ((file + rank) % 2 ? "dark" : "light");
    div.dataset.square = sq;
    if (state.lastMove && state.lastMove.includes(sq)) div.classList.add("last-move");
    if (state.selected === sq) div.classList.add("selected");
    if (state.checkSquare === sq) div.classList.add("check-sq");

    const piece = pieceAt(state.fen, sq);
    if (piece) {
      const img = document.createElement("img");
      img.className = "piece";
      img.src = `pieces/${piece}.svg`;
      img.alt = piece;
      img.draggable = false;
      div.appendChild(img);
    }
    if (targets.has(sq)) {
      const dot = document.createElement("div");
      dot.className = "dot" + (piece ? " capture" : "");
      div.appendChild(dot);
    }
    // coordinates on the edge squares
    const leftFile = state.flipped ? "h" : "a";
    const bottomRank = state.flipped ? "8" : "1";
    if (sq[0] === leftFile) {
      const c = document.createElement("span");
      c.className = "coord rank";
      c.textContent = sq[1];
      div.appendChild(c);
    }
    if (sq[1] === bottomRank) {
      const c = document.createElement("span");
      c.className = "coord file";
      c.textContent = sq[0];
      div.appendChild(c);
    }
    div.addEventListener("mousedown", (e) => {
      if (e.button !== 0) return;
      if (state.shapes.length) { state.shapes = []; renderShapes(); }
      const wasSelected = state.selected === sq;
      onSquareClick(sq);
      // if this left the piece selected, arm a potential drag
      if (state.selected === sq) {
        e.preventDefault();
        dragStart = {
          sq,
          x: e.clientX,
          y: e.clientY,
          wasSelected,
          img: boardEl.querySelector(`[data-square="${sq}"] img.piece`),
          ghost: null,
          size: 0,
        };
      }
    });
    boardEl.appendChild(div);
  }
}

function onSquareClick(sq) {
  const piece = pieceAt(state.fen, sq);
  const mine = piece && piece[0] === (state.turn === "white" ? "w" : "b");

  if (state.selected) {
    const uci = state.selected + sq;
    const candidates = state.legal.filter((m) => m.startsWith(uci));
    if (candidates.length === 1) {
      playMove(candidates[0]);
      return;
    }
    if (candidates.length > 1) {
      // promotion — ask which piece
      showPromotionPicker(uci);
      return;
    }
  }
  // deselect-on-second-click is handled on mouseup so a drag can still start
  state.selected = mine ? sq : null;
  renderBoard();
}

// ------------------------------------------------------------ drag & drop
let dragStart = null; // {sq, x, y, wasSelected, img, ghost, size}

function initDragEvents() {
  document.addEventListener("mousemove", (e) => {
    if (!dragStart) return;
    if (!dragStart.ghost) {
      if (Math.hypot(e.clientX - dragStart.x, e.clientY - dragStart.y) < 5) return;
      if (!dragStart.img) { dragStart = null; return; }
      const size = boardEl.getBoundingClientRect().width / 8;
      const ghost = dragStart.img.cloneNode();
      ghost.className = "drag-ghost";
      ghost.style.width = ghost.style.height = size + "px";
      document.body.appendChild(ghost);
      dragStart.ghost = ghost;
      dragStart.size = size;
      dragStart.img.style.opacity = "0.3";
    }
    dragStart.ghost.style.left = e.clientX - dragStart.size / 2 + "px";
    dragStart.ghost.style.top = e.clientY - dragStart.size / 2 + "px";
  });

  document.addEventListener("mouseup", (e) => {
    if (e.button !== 0 || !dragStart) return;
    const ds = dragStart;
    dragStart = null;

    if (!ds.ghost) {
      // plain click, no drag: second click on an already-selected piece deselects
      if (ds.wasSelected) {
        state.selected = null;
        renderBoard();
      }
      return;
    }

    ds.ghost.remove();
    ds.img.style.opacity = "";
    const targetSq = e.target.closest?.(".square")?.dataset.square;
    if (targetSq && targetSq !== ds.sq) {
      const uci = ds.sq + targetSq;
      const candidates = state.legal.filter((m) => m.startsWith(uci));
      if (candidates.length === 1) { playMove(candidates[0]); return; }
      if (candidates.length > 1) { showPromotionPicker(uci); return; }
    }
    renderBoard(); // dropped off-board / illegal / same square: piece snaps back
  });
}

// ---------------------------------------------------------------- shapes
const SHAPE_COLORS = { green: "#15781B", red: "#882020", blue: "#003088", yellow: "#e68f00" };
let drawing = null; // {from, to, color} while right-button is held

function modifierColor(e) {
  if (e.shiftKey) return "red";
  if (e.altKey) return "blue";
  if (e.ctrlKey || e.metaKey) return "yellow";
  return "green";
}

function squareCoords(sq) {
  const f = FILES.indexOf(sq[0]);
  const r = Number(sq[1]);
  const col = state.flipped ? 7 - f : f;
  const row = state.flipped ? r - 1 : 8 - r;
  return [col + 0.5, row + 0.5];
}

function renderShapes() {
  const svg = $("shapesSvg");
  const shapes = drawing ? [...state.shapes, drawing] : state.shapes;
  if (!shapes.length) { svg.innerHTML = ""; return; }
  let defs = "";
  for (const c of new Set(shapes.map((s) => s.color))) {
    defs += `<marker id="ah-${c}" orient="auto" markerWidth="4" markerHeight="4" refX="2.05" refY="2">` +
            `<path d="M0,0 V4 L3,2 Z" fill="${SHAPE_COLORS[c]}"/></marker>`;
  }
  let body = "";
  for (const s of shapes) {
    const color = SHAPE_COLORS[s.color];
    const [x1, y1] = squareCoords(s.from);
    if (s.from === s.to) {
      body += `<circle cx="${x1}" cy="${y1}" r="0.44" stroke="${color}" stroke-width="0.07" fill="none" opacity="0.85"/>`;
    } else {
      const [x2, y2] = squareCoords(s.to);
      const d = Math.hypot(x2 - x1, y2 - y1);
      const ux = (x2 - x1) / d, uy = (y2 - y1) / d;
      const sx = x1 + ux * 0.28, sy = y1 + uy * 0.28;
      const ex = x2 - ux * 0.34, ey = y2 - uy * 0.34;
      body += `<line x1="${sx}" y1="${sy}" x2="${ex}" y2="${ey}" stroke="${color}" ` +
              `stroke-width="0.22" stroke-linecap="round" opacity="0.85" marker-end="url(#ah-${s.color})"/>`;
    }
  }
  svg.innerHTML = `<defs>${defs}</defs>${body}`;
}

function finalizeShape(shape) {
  const i = state.shapes.findIndex((s) => s.from === shape.from && s.to === shape.to);
  if (i >= 0 && state.shapes[i].color === shape.color) state.shapes.splice(i, 1);
  else if (i >= 0) state.shapes[i] = shape;
  else state.shapes.push(shape);
}

function initShapeEvents() {
  const box = $("boardBox");
  box.addEventListener("contextmenu", (e) => e.preventDefault());
  box.addEventListener("mousedown", (e) => {
    if (e.button !== 2) return;
    const sq = e.target.closest(".square")?.dataset.square;
    if (!sq) return;
    drawing = { from: sq, to: sq, color: modifierColor(e) };
    renderShapes();
  });
  document.addEventListener("mousemove", (e) => {
    if (!drawing) return;
    const sq = e.target.closest?.(".square")?.dataset.square;
    const color = modifierColor(e);
    if ((sq && sq !== drawing.to) || color !== drawing.color) {
      if (sq) drawing.to = sq;
      drawing.color = color;
      renderShapes();
    }
  });
  document.addEventListener("mouseup", (e) => {
    if (e.button !== 2 || !drawing) return;
    drawing.color = modifierColor(e);
    finalizeShape(drawing);
    drawing = null;
    renderShapes();
  });
}

function showPromotionPicker(uciBase) {
  const overlay = document.createElement("div");
  overlay.className = "promo-overlay";
  const box = document.createElement("div");
  box.className = "promo-choices";
  const color = state.turn === "white" ? "w" : "b";
  for (const p of ["q", "r", "b", "n"]) {
    const img = document.createElement("img");
    img.src = `pieces/${color}${p.toUpperCase()}.svg`;
    img.addEventListener("click", () => {
      overlay.remove();
      playMove(uciBase + p);
    });
    box.appendChild(img);
  }
  overlay.addEventListener("click", (e) => { if (e.target === overlay) overlay.remove(); });
  overlay.appendChild(box);
  $("boardBox").appendChild(overlay);
}

function playMove(uci) {
  // if viewing the past, the new move replaces the future line
  state.moves = state.moves.slice(0, state.ply);
  state.moves.push(uci);
  state.ply = state.moves.length;
  syncState();
}

// ---------------------------------------------------------------- moves panel
function renderMoves() {
  const el = $("moveList");
  el.innerHTML = "";
  state.sans.forEach((san, i) => {
    if (i % 2 === 0) {
      const num = document.createElement("span");
      num.className = "num";
      num.textContent = `${i / 2 + 1}.`;
      el.appendChild(num);
    }
    const mv = document.createElement("span");
    mv.className = "mv" + (i === state.ply - 1 ? " current" : "");
    mv.textContent = san;
    mv.addEventListener("click", () => { state.ply = i + 1; syncState(); });
    el.appendChild(mv);
  });
  const current = el.querySelector(".current");
  if (current) current.scrollIntoView({ block: "nearest" });
}

function goTo(ply) {
  const clamped = Math.max(0, Math.min(ply, state.moves.length));
  if (clamped === state.ply) return;
  state.ply = clamped;
  syncState();
}

// ---------------------------------------------------------------- analysis ws
let ws = null;
let wsReady = false;

function connectWs() {
  ws = new WebSocket(`ws://${location.host}/ws`);
  ws.onopen = () => { wsReady = true; requestAnalysis(); };
  ws.onclose = () => { wsReady = false; setTimeout(connectWs, 1500); };
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.type === "analysis") {
      if (msg.fen !== state.fen) return; // stale
      state.lines = msg.lines;
      renderAnalysis(msg);
    } else if (msg.type === "error") {
      $("engineStats").textContent = "engine error: " + msg.message;
    }
  };
}

function requestAnalysis() {
  state.lines = [];
  renderAnalysis({ lines: [] });
  if (wsReady) {
    ws.send(JSON.stringify({ type: "analyze", engine: state.engine, fen: state.fen }));
  }
}

function evalText(line) {
  if (line.mate !== null && line.mate !== undefined) {
    return (line.mate > 0 ? "#" : "#-") + Math.abs(line.mate);
  }
  return (line.cp >= 0 ? "+" : "") + (line.cp / 100).toFixed(2);
}

function renderAnalysis(msg) {
  const linesEl = $("engineLines");
  const statsEl = $("engineStats");
  linesEl.innerHTML = "";

  if (msg.game_over) {
    linesEl.innerHTML = `<div class="placeholder">Game over — nothing to analyze.</div>`;
    statsEl.innerHTML = "&nbsp;";
    updateEvalBar(null);
    return;
  }
  if (!msg.lines.length) {
    linesEl.innerHTML = `<div class="placeholder">Thinking…</div>`;
    statsEl.innerHTML = "&nbsp;";
    return;
  }

  for (const line of msg.lines) {
    const li = document.createElement("li");
    const ev = document.createElement("span");
    ev.className = "ev " + (goodForWhite(line) ? "white-adv" : "black-adv");
    ev.textContent = evalText(line);
    const pv = document.createElement("span");
    pv.className = "pv";
    pv.textContent = line.san;
    pv.title = line.san;
    li.appendChild(ev);
    li.appendChild(pv);
    li.addEventListener("click", () => playMove(line.uci_first));
    linesEl.appendChild(li);
  }

  const best = msg.lines[0];
  updateEvalBar(best);
  const depth = best.depth ?? "?";
  const nodes = msg.nodes ? formatNum(msg.nodes) : "";
  const nps = msg.nps ? formatNum(msg.nps) + " n/s" : "";
  statsEl.textContent = `depth ${depth}   ${nodes}${nodes ? " nodes" : ""}   ${nps}`;
}

function goodForWhite(line) {
  if (line.mate !== null && line.mate !== undefined) return line.mate > 0;
  return line.cp >= 0;
}

function formatNum(n) {
  if (n >= 1e9) return (n / 1e9).toFixed(1) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(0) + "k";
  return String(n);
}

function updateEvalBar(line) {
  const bar = $("evalBarWhite");
  const label = $("evalBarLabel");
  if (!line) {
    bar.style.height = "50%";
    label.textContent = "";
    return;
  }
  let frac;
  if (line.mate !== null && line.mate !== undefined) {
    frac = line.mate > 0 ? 1 : 0;
  } else {
    frac = 1 / (1 + Math.exp(-0.004 * line.cp)); // lichess-style squash
  }
  bar.style.height = (frac * 100).toFixed(1) + "%";
  label.textContent = evalText(line);
  label.style.color = frac > 0.1 ? "#666" : "#bbb";
}

// ---------------------------------------------------------------- chat
async function sendChat(text) {
  if (!text.trim()) return;
  const messagesEl = $("chatMessages");
  const hint = messagesEl.querySelector(".chat-hint");
  if (hint) hint.remove();

  state.chat.push({ role: "user", content: text });
  const userDiv = document.createElement("div");
  userDiv.className = "chat-msg user";
  userDiv.textContent = text;
  messagesEl.appendChild(userDiv);

  const botDiv = document.createElement("div");
  botDiv.className = "chat-msg assistant thinking";
  messagesEl.appendChild(botDiv);
  messagesEl.scrollTop = messagesEl.scrollHeight;

  $("chatSend").disabled = true;
  try {
    const resp = await fetch("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: $("modelSelect").value,
        messages: state.chat,
        fen: state.fen,
        sans: state.sans.slice(0, state.ply),
        engine: state.engine,
        lines: state.lines,
      }),
    });
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    let full = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      full += decoder.decode(value, { stream: true });
      botDiv.textContent = full;
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
    state.chat.push({ role: "assistant", content: full });
  } catch (err) {
    botDiv.textContent = "[error: " + err.message + "]";
  } finally {
    botDiv.classList.remove("thinking");
    $("chatSend").disabled = false;
  }
}

async function loadEngines() {
  const sel = $("engineSelect");
  try {
    const data = await (await fetch("/api/engines")).json();
    sel.innerHTML = "";
    for (const eng of data.engines) {
      const opt = document.createElement("option");
      opt.value = eng.id;
      opt.textContent = eng.label;
      sel.appendChild(opt);
    }
    if (data.engines.length && !data.engines.some((e) => e.id === state.engine)) {
      state.engine = data.engines[0].id;
    }
    sel.value = state.engine;
  } catch {
    sel.innerHTML = `<option value="${state.engine}">${state.engine}</option>`;
  }
}

async function loadModels() {
  const sel = $("modelSelect");
  try {
    const data = await (await fetch("/api/models")).json();
    sel.innerHTML = "";
    for (const name of data.models) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      sel.appendChild(opt);
    }
    if (!data.models.length) {
      sel.innerHTML = `<option value="${data.default}">${data.default}</option>`;
    }
  } catch {
    sel.innerHTML = `<option value="gemma4:e4b">gemma4:e4b</option>`;
  }
}

// ---------------------------------------------------------------- events
$("btnStart").addEventListener("click", () => goTo(0));
$("btnPrev").addEventListener("click", () => goTo(state.ply - 1));
$("btnNext").addEventListener("click", () => goTo(state.ply + 1));
$("btnEnd").addEventListener("click", () => goTo(state.moves.length));
$("btnFlip").addEventListener("click", () => {
  state.flipped = !state.flipped;
  $("evalBar").classList.toggle("flipped", state.flipped);
  renderBoard();
  renderShapes();
});
$("btnReset").addEventListener("click", () => {
  state.startFen = START_FEN;
  state.moves = [];
  state.ply = 0;
  state.chat = [];
  $("chatMessages").innerHTML =
    '<div class="chat-hint">Ask about the position — the current FEN, move history and engine lines are sent along automatically.</div>';
  $("fenInput").value = "";
  syncState();
});

async function loadFen() {
  const fen = $("fenInput").value.trim();
  if (!fen) return;
  const prev = { startFen: state.startFen, moves: state.moves, ply: state.ply };
  state.startFen = fen;
  state.moves = [];
  state.ply = 0;
  if (!(await syncState())) Object.assign(state, prev);
}
$("btnLoadFen").addEventListener("click", loadFen);
$("fenInput").addEventListener("keydown", (e) => { if (e.key === "Enter") loadFen(); });

$("engineSelect").addEventListener("change", (e) => {
  state.engine = e.target.value;
  requestAnalysis();
});

$("chatForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("chatInput");
  const text = input.value;
  input.value = "";
  sendChat(text);
});
$("chatInput").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    $("chatForm").requestSubmit();
  }
});
document.querySelectorAll(".quick-prompts button").forEach((btn) =>
  btn.addEventListener("click", () => sendChat(btn.dataset.prompt))
);

document.addEventListener("keydown", (e) => {
  if (["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
  if (e.key === "ArrowLeft") goTo(state.ply - 1);
  else if (e.key === "ArrowRight") goTo(state.ply + 1);
  else if (e.key === "Home") goTo(0);
  else if (e.key === "End") goTo(state.moves.length);
  else if (e.key === "f") $("btnFlip").click();
});

// ---------------------------------------------------------------- themes
function initThemes() {
  const ui = localStorage.getItem("uiTheme") || "dark";
  const board = localStorage.getItem("boardTheme") || "brown";
  document.body.dataset.theme = ui;
  document.body.dataset.board = board;
  $("uiThemeSelect").value = ui;
  $("boardThemeSelect").value = board;
  $("uiThemeSelect").addEventListener("change", (e) => {
    document.body.dataset.theme = e.target.value;
    localStorage.setItem("uiTheme", e.target.value);
  });
  $("boardThemeSelect").addEventListener("change", (e) => {
    document.body.dataset.board = e.target.value;
    localStorage.setItem("boardTheme", e.target.value);
  });
}

// board sizing: fill available height
function sizeBoard() {
  const size = Math.min(window.innerHeight - 130, window.innerWidth - 800, 800);
  document.documentElement.style.setProperty("--board-size", Math.max(320, size) + "px");
}
window.addEventListener("resize", sizeBoard);

// ---------------------------------------------------------------- init
(async function init() {
  initThemes();
  initShapeEvents();
  initDragEvents();
  sizeBoard();
  await loadEngines(); // engine id must be settled before analysis starts
  connectWs();
  loadModels();
  syncState();
})();
