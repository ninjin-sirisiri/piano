'use strict';

// ═══════════════════════════════════════════════════════════════════════════
// MIDI PARSER
// ═══════════════════════════════════════════════════════════════════════════

class MidiParser {
  constructor(buffer) {
    this.buf = new Uint8Array(buffer);
    this.pos = 0;
  }

  u8()  { return this.buf[this.pos++]; }
  u16() { return (this.u8() << 8) | this.u8(); }
  u32() { return ((this.u8() << 24) | (this.u8() << 16) | (this.u8() << 8) | this.u8()) >>> 0; }

  vlq() {
    let v = 0, b;
    do { b = this.u8(); v = (v << 7) | (b & 0x7F); } while (b & 0x80);
    return v;
  }

  str(n) {
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(this.u8());
    return s;
  }

  parse() {
    if (this.str(4) !== 'MThd') throw new Error('MIDIファイルではありません');
    this.u32(); // header length (always 6)
    const format   = this.u16();
    const ntrks    = this.u16();
    const division = this.u16();
    const tracks   = [];
    for (let i = 0; i < ntrks; i++) tracks.push(this.parseTrack());
    return { format, ntrks, division, tracks };
  }

  parseTrack() {
    if (this.str(4) !== 'MTrk') throw new Error('MTrk が見つかりません');
    const trackLen = this.u32();
    const end      = this.pos + trackLen;
    const events = [];
    let lastStatus = 0;
    let name = '';

    while (this.pos < end) {
      const delta = this.vlq();
      let status  = this.buf[this.pos];

      if (status & 0x80) { lastStatus = status; this.pos++; }
      else { status = lastStatus; } // running status

      const hi = (status >> 4) & 0xF;
      const ch = status & 0xF;

      if (status === 0xFF) {
        // Meta event
        const mt = this.u8();
        const ml = this.vlq();
        const md = Array.from({ length: ml }, () => this.u8());
        if (mt === 0x51 && ml === 3) {
          events.push({ delta, type: 'tempo', value: (md[0] << 16) | (md[1] << 8) | md[2] });
        } else if (mt === 0x03) {
          name = md.map(b => String.fromCharCode(b)).join('');
        }
        // other meta events ignored
      } else if (status === 0xF0 || status === 0xF7) {
        // SysEx
        this.pos += this.vlq();
      } else if (hi === 0x9) {
        const note = this.u8(), vel = this.u8();
        events.push({ delta, type: vel > 0 ? 'noteOn' : 'noteOff', ch, note });
      } else if (hi === 0x8) {
        const note = this.u8(); this.u8();
        events.push({ delta, type: 'noteOff', ch, note });
      } else if (hi === 0xA) { this.pos += 2; } // aftertouch
      else if (hi === 0xB)   { this.pos += 2; } // control change
      else if (hi === 0xC)   { this.pos += 1; } // program change
      else if (hi === 0xD)   { this.pos += 1; } // channel pressure
      else if (hi === 0xE)   { this.pos += 2; } // pitch bend
    }

    this.pos = end;
    return { name, events };
  }
}

// ─── Convert MIDI tracks → Note objects with time in seconds ───────────────

function buildNotes(midi) {
  // Build global tempo map from all tracks
  const tempoChanges = [{ tick: 0, tempo: 500000 }];
  for (const track of midi.tracks) {
    let tick = 0;
    for (const ev of track.events) {
      tick += ev.delta;
      if (ev.type === 'tempo') tempoChanges.push({ tick, tempo: ev.value });
    }
  }
  tempoChanges.sort((a, b) => a.tick - b.tick);

  // Deduplicate same-tick entries (keep last)
  const tm = [tempoChanges[0]];
  for (let i = 1; i < tempoChanges.length; i++) {
    if (tempoChanges[i].tick === tm[tm.length - 1].tick) tm[tm.length - 1] = tempoChanges[i];
    else tm.push(tempoChanges[i]);
  }

  function ticksToSec(ticks) {
    let sec = 0, lt = 0, tempo = 500000;
    for (const t of tm) {
      if (t.tick >= ticks) break;
      sec += (t.tick - lt) * tempo / (midi.division * 1e6);
      lt = t.tick; tempo = t.tempo;
    }
    return sec + (ticks - lt) * tempo / (midi.division * 1e6);
  }

  const trackNotes = [];
  for (let ti = 0; ti < midi.tracks.length; ti++) {
    const track  = midi.tracks[ti];
    const active = {};
    let tick = 0;
    const notes = [];

    for (const ev of track.events) {
      tick += ev.delta;
      if (ev.type === 'noteOn') {
        active[`${ev.note}_${ev.ch}`] = tick;
      } else if (ev.type === 'noteOff') {
        const k = `${ev.note}_${ev.ch}`;
        if (active[k] !== undefined) {
          const startSec = ticksToSec(active[k]);
          notes.push({
            midi:     ev.note,
            time:     startSec,
            duration: Math.max(ticksToSec(tick) - startSec, 0.06),
            ch:       ev.ch,
            track:    ti
          });
          delete active[k];
        }
      }
    }

    // Exclude drum channel (ch 9) and empty tracks
    const melodicNotes = notes.filter(n => n.ch !== 9);
    if (melodicNotes.length > 0) {
      trackNotes.push({ ti, name: track.name, notes: melodicNotes });
    }
  }

  return trackNotes;
}

// ─── Assign right / left hand ──────────────────────────────────────────────

function assignHands(trackNotes) {
  const allNotes = trackNotes.flatMap(t => t.notes);
  if (allNotes.length === 0) return { right: [], left: [] };

  if (trackNotes.length === 1) {
    // Single track: split at median pitch
    const sorted = [...allNotes].sort((a, b) => a.midi - b.midi);
    const median = sorted[Math.floor(sorted.length / 2)].midi;
    return {
      right: allNotes.filter(n => n.midi >= median),
      left:  allNotes.filter(n => n.midi <  median)
    };
  }

  // Multiple tracks: highest average pitch → right hand
  const ranked = trackNotes
    .map(t => ({ ...t, avg: t.notes.reduce((s, n) => s + n.midi, 0) / t.notes.length }))
    .sort((a, b) => b.avg - a.avg);

  return {
    right: ranked[0].notes,
    left:  ranked.length > 1 ? ranked[1].notes : []
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// KEYBOARD
// ═══════════════════════════════════════════════════════════════════════════

const WHITE_STEPS = [0, 2, 4, 5, 7, 9, 11]; // semitones of C D E F G A B
const NOTE_NAMES  = ['C','C#','D','D#','E','F','F#','G','G#','A','A#','B'];

function isBlack(n) { return !WHITE_STEPS.includes(n % 12); }

let keyLayout = []; // { midi, x, w, cx, isBlack, el }

function buildKeyboard(notes) {
  const container = document.getElementById('keyboard');
  container.innerHTML = '';
  keyLayout = [];

  if (!notes || notes.length === 0) return;

  let minNote = Math.min(...notes.map(n => n.midi));
  let maxNote = Math.max(...notes.map(n => n.midi));
  // Extend to full octave boundaries
  minNote = Math.floor(minNote / 12) * 12;
  maxNote = Math.ceil((maxNote + 1) / 12) * 12 - 1;
  if (maxNote - minNote < 11) maxNote = minNote + 11;

  const totalW = window.innerWidth;
  const whites  = [];
  for (let n = minNote; n <= maxNote; n++) { if (!isBlack(n)) whites.push(n); }

  const ww = totalW / whites.length;
  const wh = 110;
  const bw = Math.round(ww * 0.58);
  const bh = Math.round(wh * 0.62);

  // White keys
  const whiteX = {};
  whites.forEach((note, i) => {
    const x  = i * ww;
    whiteX[note] = x;
    const el = document.createElement('div');
    el.className = 'key white-key';
    el.style.cssText = `left:${x}px;width:${ww}px;height:${wh}px;`;
    el.dataset.midi  = note;

    // Label every C note for orientation
    if (note % 12 === 0) {
      const lbl = document.createElement('span');
      lbl.className   = 'key-label';
      lbl.textContent = NOTE_NAMES[note % 12] + (Math.floor(note / 12) - 1);
      el.appendChild(lbl);
    }

    container.appendChild(el);
    keyLayout.push({ midi: note, x, w: ww, cx: x + ww / 2, isBlack: false, el });
  });

  // Black keys
  for (let n = minNote; n <= maxNote; n++) {
    if (!isBlack(n)) continue;
    let lw = n - 1; while (isBlack(lw)) lw--;
    let rw = n + 1; while (isBlack(rw)) rw++;
    if (whiteX[lw] === undefined || whiteX[rw] === undefined) continue;

    const cx = (whiteX[lw] + ww + whiteX[rw]) / 2;
    const bx = cx - bw / 2;
    const el = document.createElement('div');
    el.className = 'key black-key';
    el.style.cssText = `left:${bx}px;width:${bw}px;height:${bh}px;`;
    el.dataset.midi  = n;
    container.appendChild(el);
    keyLayout.push({ midi: n, x: bx, w: bw, cx, isBlack: true, el });
  }

  keyLayout.sort((a, b) => a.midi - b.midi);

  for (const key of keyLayout) {
    key.el.addEventListener('pointerdown', e => {
      e.preventDefault();
      handleKeyPress(key.midi);
    });
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// AUDIO  (Web Audio API)
// ═══════════════════════════════════════════════════════════════════════════

let audioCtx = null;
let bgmGain  = null;
let tapGain  = null;

function initAudio() {
  if (audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  bgmGain  = audioCtx.createGain();
  bgmGain.gain.value = 0.22;
  bgmGain.connect(audioCtx.destination);
  tapGain  = audioCtx.createGain();
  tapGain.gain.value = 0.7;
  tapGain.connect(audioCtx.destination);
}

function playNoteAt(midiNote, when, duration, gainNode) {
  const freq = 440 * Math.pow(2, (midiNote - 69) / 12);
  const osc  = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.connect(gain);
  gain.connect(gainNode);

  osc.type = 'triangle';
  osc.frequency.setValueAtTime(freq, when);

  // Piano-like envelope: fast attack, moderate decay, low sustain, quick release
  const atk = when + 0.008;
  const dec = when + Math.min(duration * 0.25, 0.18);
  const rel = when + duration;
  gain.gain.setValueAtTime(0,   when);
  gain.gain.linearRampToValueAtTime(1.0, atk);
  gain.gain.exponentialRampToValueAtTime(0.25, dec);
  gain.gain.setValueAtTime(0.25, rel);
  gain.gain.linearRampToValueAtTime(0, rel + 0.12);

  osc.start(when);
  osc.stop(rel + 0.2);
}

function playTapNote(midiNote) {
  if (!audioCtx) initAudio();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  playNoteAt(midiNote, audioCtx.currentTime, 0.55, tapGain);
}

// ═══════════════════════════════════════════════════════════════════════════
// GAME STATE
// ═══════════════════════════════════════════════════════════════════════════

let gameNotes     = { right: [], left: [] };
let currentMode   = 'right';
let gameState     = 'idle'; // 'idle' | 'playing'
let gameStartTime = 0;
let hitNotes      = new Set();
let bgmQueue      = [];
let bgmIdx        = 0;

const FALL_SPEED   = 250;  // px / sec
const JUDGE_WINDOW = 0.25; // ±250 ms
let   JUDGMENT_Y   = 0;

function activeNotes() { return gameNotes[currentMode] || []; }

// ═══════════════════════════════════════════════════════════════════════════
// CANVAS RENDERING
// ═══════════════════════════════════════════════════════════════════════════

const canvas = document.getElementById('game-canvas');
const ctx    = canvas.getContext('2d');
let   rafId  = null;

function resizeCanvas() {
  canvas.width  = canvas.clientWidth  || window.innerWidth;
  canvas.height = canvas.clientHeight || 400;
  JUDGMENT_Y    = canvas.height - 18;
}

function keyInfo(midiNote) {
  return keyLayout.find(k => k.midi === midiNote) || null;
}

function drawRoundRect(x, y, w, h, r) {
  const cr = Math.min(r, w / 2, h / 2);
  if (ctx.roundRect) {
    ctx.roundRect(x, y, w, h, cr);
  } else {
    ctx.rect(x, y, w, h);
  }
}

function drawFrame() {
  const gameTime = audioCtx ? audioCtx.currentTime - gameStartTime : -9999;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // ── Subtle vertical grid lines aligned to white keys ──────────────────
  ctx.strokeStyle = 'rgba(255,255,255,0.04)';
  ctx.lineWidth   = 1;
  for (const key of keyLayout) {
    if (!key.isBlack) {
      ctx.beginPath();
      ctx.moveTo(key.x, 0);
      ctx.lineTo(key.x, JUDGMENT_Y);
      ctx.stroke();
    }
  }

  // ── Judgment line ──────────────────────────────────────────────────────
  ctx.strokeStyle = 'rgba(255,255,255,0.3)';
  ctx.lineWidth   = 2;
  ctx.beginPath();
  ctx.moveTo(0, JUDGMENT_Y);
  ctx.lineTo(canvas.width, JUDGMENT_Y);
  ctx.stroke();

  // ── Falling bars ───────────────────────────────────────────────────────
  const notes = activeNotes();
  for (const note of notes) {
    const ki = keyInfo(note.midi);
    if (!ki) continue;

    const barH  = Math.max(note.duration * FALL_SPEED, 8);
    const yBot  = JUDGMENT_Y - (note.time - gameTime) * FALL_SPEED;
    const yTop  = yBot - barH;

    if (yBot < 0 || yTop > canvas.height + 10) continue;

    const bw   = ki.w * (ki.isBlack ? 0.82 : 0.74);
    const bx   = ki.cx - bw / 2;
    const atLine = Math.abs(note.time - gameTime) < JUDGE_WINDOW;
    const isHit  = hitNotes.has(note);

    ctx.save();
    ctx.beginPath();
    drawRoundRect(bx, yTop, bw, barH, 4);

    if (isHit) {
      ctx.shadowBlur  = 20;
      ctx.shadowColor = '#fcd34d';
      const g = ctx.createLinearGradient(bx, yTop, bx, yBot);
      g.addColorStop(0, '#f59e0b');
      g.addColorStop(1, '#fde68a');
      ctx.fillStyle = g;
    } else if (atLine) {
      ctx.shadowBlur  = 14;
      ctx.shadowColor = '#93c5fd';
      const g = ctx.createLinearGradient(bx, yTop, bx, yBot);
      g.addColorStop(0, '#3b82f6');
      g.addColorStop(1, '#7dd3fc');
      ctx.fillStyle = g;
    } else {
      const g = ctx.createLinearGradient(bx, yTop, bx, yBot);
      g.addColorStop(0, '#1d4ed8');
      g.addColorStop(1, '#2563eb');
      ctx.fillStyle = g;
    }

    ctx.fill();
    ctx.restore();
  }

  // ── Highlight "incoming" keys on keyboard ─────────────────────────────
  for (const key of keyLayout) {
    key.el.classList.remove('incoming');
  }
  for (const note of notes) {
    const timeLeft = note.time - gameTime;
    if (timeLeft >= 0 && timeLeft <= 0.4) {
      const ki = keyInfo(note.midi);
      if (ki) ki.el.classList.add('incoming');
    }
  }

  // ── BGM lookahead scheduling ───────────────────────────────────────────
  if (gameState === 'playing') {
    scheduleBGM(gameTime);

    // Check if song finished
    const last = bgmQueue[bgmQueue.length - 1];
    if (last && gameTime > last.time + last.duration + 1.5) {
      endGame();
      return;
    }

    rafId = requestAnimationFrame(drawFrame);
  }
}

function scheduleBGM(gameTime) {
  const ahead = gameTime + 2.0;
  while (bgmIdx < bgmQueue.length && bgmQueue[bgmIdx].time <= ahead) {
    const note = bgmQueue[bgmIdx++];
    if (note.time >= gameTime - 0.05) {
      playNoteAt(note.midi, gameStartTime + note.time, note.duration, bgmGain);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// INPUT
// ═══════════════════════════════════════════════════════════════════════════

function handleKeyPress(midiNote) {
  if (!audioCtx) initAudio();
  playTapNote(midiNote);

  const ki = keyInfo(midiNote);
  if (ki) {
    ki.el.classList.add('active');
    setTimeout(() => ki.el.classList.remove('active'), 180);
  }

  if (gameState !== 'playing') return;

  const gameTime = audioCtx.currentTime - gameStartTime;
  const candidates = activeNotes().filter(n =>
    n.midi === midiNote &&
    !hitNotes.has(n) &&
    Math.abs(n.time - gameTime) <= JUDGE_WINDOW
  );

  if (candidates.length > 0) {
    const best = candidates.reduce((a, b) =>
      Math.abs(a.time - gameTime) < Math.abs(b.time - gameTime) ? a : b
    );
    hitNotes.add(best);

    if (ki) {
      ki.el.classList.add('hit');
      setTimeout(() => ki.el.classList.remove('hit'), 400);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// GAME CONTROL
// ═══════════════════════════════════════════════════════════════════════════

function startGame() {
  initAudio();
  if (audioCtx.state === 'suspended') audioCtx.resume();

  hitNotes.clear();

  const travelTime  = JUDGMENT_Y / FALL_SPEED;
  gameStartTime     = audioCtx.currentTime + travelTime;
  gameState         = 'playing';

  // BGM plays both hands for full accompaniment
  const allNotes = [...(gameNotes.right || []), ...(gameNotes.left || [])];
  bgmQueue = allNotes.sort((a, b) => a.time - b.time);
  bgmIdx   = 0;

  document.getElementById('btn-start').hidden = true;
  document.getElementById('btn-reset').hidden = false;

  if (rafId) cancelAnimationFrame(rafId);
  rafId = requestAnimationFrame(drawFrame);
}

function resetGame() {
  gameState = 'idle';
  if (rafId) cancelAnimationFrame(rafId);
  hitNotes.clear();
  bgmQueue = [];
  bgmIdx   = 0;

  // Clear key highlights
  for (const key of keyLayout) {
    key.el.classList.remove('incoming', 'hit', 'active');
  }

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  document.getElementById('btn-start').hidden = false;
  document.getElementById('btn-reset').hidden = true;
}

function endGame() {
  gameState = 'idle';
  if (rafId) cancelAnimationFrame(rafId);

  const total   = activeNotes().length;
  const hitCount = hitNotes.size;
  const pct     = total > 0 ? Math.round(hitCount / total * 100) : 0;

  ctx.fillStyle = 'rgba(15,23,42,0.78)';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle   = '#f8fafc';
  ctx.font        = `bold ${Math.min(canvas.width * 0.06, 36)}px sans-serif`;
  ctx.textAlign   = 'center';
  ctx.fillText(`演奏終了！ ${hitCount} / ${total} (${pct}%)`, canvas.width / 2, canvas.height / 2);
  ctx.font        = `${Math.min(canvas.width * 0.04, 22)}px sans-serif`;
  ctx.fillStyle   = '#94a3b8';
  ctx.fillText('リセットして再挑戦！', canvas.width / 2, canvas.height / 2 + 50);
  ctx.textAlign   = 'left';

  document.getElementById('btn-start').hidden = false;
  document.getElementById('btn-reset').hidden = true;
}

function setMode(mode) {
  if (gameState === 'playing') resetGame();
  currentMode = mode;
  document.querySelectorAll('.mode-btn').forEach(b => b.classList.remove('active'));
  document.getElementById('btn-' + mode).classList.add('active');
  buildKeyboard(activeNotes());
  resizeCanvas();
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

// ═══════════════════════════════════════════════════════════════════════════
// INIT
// ═══════════════════════════════════════════════════════════════════════════

async function init() {
  const overlay    = document.getElementById('overlay');
  const overlayTxt = document.getElementById('overlay-text');

  try {
    const res = await fetch('./music.mid');
    if (!res.ok) throw new Error(`music.mid が見つかりません (HTTP ${res.status})`);
    const buf        = await res.arrayBuffer();
    const midi       = new MidiParser(buf).parse();
    const trackNotes = buildNotes(midi);
    gameNotes        = assignHands(trackNotes);

    console.log(`右手: ${gameNotes.right.length}音符, 左手: ${gameNotes.left.length}音符`);

    if (gameNotes.right.length === 0 && gameNotes.left.length === 0) {
      throw new Error('音符データが読み込めませんでした');
    }

    overlay.hidden = true;

    buildKeyboard(activeNotes());
    resizeCanvas();
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // Buttons
    document.getElementById('btn-right').addEventListener('click', () => setMode('right'));
    document.getElementById('btn-left') .addEventListener('click', () => setMode('left'));
    document.getElementById('btn-start').addEventListener('click', startGame);
    document.getElementById('btn-reset').addEventListener('click', resetGame);

    window.addEventListener('resize', () => {
      buildKeyboard(activeNotes());
      resizeCanvas();
    });

  } catch (err) {
    overlayTxt.textContent = '❌ ' + err.message;
    console.error(err);
  }
}

init();
