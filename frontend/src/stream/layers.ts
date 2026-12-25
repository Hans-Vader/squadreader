// What the streamer tools draw ON the map: ground control, hotspots, kill lines
// and the pen. Fork-only. Drawn into the map's own canvas, after everything
// else, so a clip recorded from that canvas (ClipRecorder) carries them too.
// MapCanvas calls drawStreamLayers once per frame; with the Stream button off
// that call returns at its second line.

import { coord, worldToScreen } from "../canvas/worldToScreen";
import { restoreState, saveState } from "../canvas/canvasState";
import { teamColor } from "../canvas/draw";
import { useViewerStore } from "../state/viewerStore";
import type { Snapshot, ViewState } from "../state/types";
import {
  createKillState, extendKillGeo, hotspots, territory,
  type Bounds, type KillGeo, type KillState, type Source, type TimelineEntry,
} from "./logic";
import { useStream, type Shape } from "./streamStore";

interface Canvas { width: number; height: number; dpr: number }

/** The view the map last drew with (follow camera included), for the pen. */
export const drawn: { view: ViewState | null } = { view: null };
/** The stroke being drawn. Outside React: it changes at pointer rate. */
export const draft: { shape: Shape | null } = { shape: null };

// One kill list per loaded timeline: a seek that restarts the download swaps
// the timeline array, and the old list goes with it.
const killCache = new WeakMap<readonly TimelineEntry[], KillState>();
export function killsFor(frames: readonly Snapshot[],
                         timeline: readonly TimelineEntry[]): KillGeo[] {
  let st = killCache.get(timeline);
  if (!st) { st = createKillState(); killCache.set(timeline, st); }
  extendKillGeo(st, frames, timeline);
  return st.out;
}

// --- ground control ----------------------------------------------------------------

const GRID = 48;
const RGB: Record<1 | 2, [number, number, number]> = { 1: [216, 74, 84], 2: [90, 160, 224] };
const front: { cv: HTMLCanvasElement | null; idx: number; at: number; b: Bounds | null } =
  { cv: null, idx: -1, at: 0, b: null };

function sources(snap: Snapshot): Source[] {
  const out: Source[] = [];
  for (const p of snap.players ?? []) {
    const s = p.soldier;
    if (s?.position && (s.health ?? 0) > 0) out.push({ x: s.position.x, y: s.position.y, team: p.teamId });
  }
  // A flag or a radio holds ground with nobody standing on it.
  for (const z of snap.captureZones ?? []) {
    if (z.position && z.owningTeam) out.push({ x: z.position.x, y: z.position.y, team: z.owningTeam, weight: 6 });
  }
  for (const d of snap.deployables ?? []) {
    if (d.isFob && d.position) out.push({ x: d.position.x, y: d.position.y, team: d.team, weight: 3 });
  }
  return out;
}

function drawFront(ctx: CanvasRenderingContext2D, snap: Snapshot, view: ViewState, cs: Canvas): void {
  const tl = coord(snap.gameState?.layer?.topLeft), br = coord(snap.gameState?.layer?.bottomRight);
  const b: Bounds = tl && br
    ? { minX: Math.min(tl[0], br[0]), minY: Math.min(tl[1], br[1]),
        maxX: Math.max(tl[0], br[0]), maxY: Math.max(tl[1], br[1]) }
    : { minX: view.minX, minY: view.minY, maxX: view.maxX, maxY: view.maxY };
  // Recomputed per recorded frame, and at a time-lapse's pace no more than
  // ten times a second: 48 x 48 cells against a hundred players is cheap, not free.
  const idx = useViewerStore.getState().replay.currentIdx;
  const now = performance.now();
  if (!front.cv || (idx !== front.idx && now - front.at >= 100)) {
    const cv = front.cv ?? (front.cv = document.createElement("canvas"));
    cv.width = cv.height = GRID;
    const g = territory(sources(snap), b, GRID);
    const img = new ImageData(GRID, GRID);
    for (let i = 0; i < g.length; i++) {
      const v = g[i]!;
      if (!v) continue;
      const c = RGB[v > 0 ? 1 : 2];
      img.data.set([c[0], c[1], c[2], Math.round(Math.abs(v) * 85)], i * 4);
    }
    cv.getContext("2d")!.putImageData(img, 0, 0);
    front.idx = idx; front.at = now; front.b = b;
  }
  const fb = front.b ?? b;
  const [x0, y0] = worldToScreen(view, cs, fb.minX, fb.minY);
  const [x1, y1] = worldToScreen(view, cs, fb.maxX, fb.maxY);
  // Stretched with smoothing on, the 48 cells become soft blobs: no blur pass needed.
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(front.cv!, x0, y0, x1 - x0, y1 - y0);
}

// --- hotspots and kill lines ---------------------------------------------------------

function drawHotspots(ctx: CanvasRenderingContext2D, kills: KillGeo[], nowMs: number,
                      view: ViewState, cs: Canvas): void {
  const phase = (performance.now() % 1400) / 1400;
  for (const h of hotspots(kills, nowMs)) {
    const [x, y] = worldToScreen(view, cs, h.x, h.y);
    const r = (22 + Math.min(10, h.n) * 4) * cs.dpr;
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = "#ffb020";
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#ffb020";
    ctx.lineWidth = 2 * cs.dpr;
    for (const p of [phase, (phase + 0.5) % 1]) {
      ctx.globalAlpha = 0.75 * (1 - p);
      ctx.beginPath(); ctx.arc(x, y, r * (0.55 + 0.75 * p), 0, Math.PI * 2); ctx.stroke();
    }
  }
  ctx.globalAlpha = 1;
}

const LINE_MS = 5000;        // how long a kill line stays, on the match clock
const LONG_SHOT_M = 300;     // from here a shot gets its distance written on it

function drawKillLines(ctx: CanvasRenderingContext2D, kills: KillGeo[], nowMs: number,
                       view: ViewState, cs: Canvas): void {
  ctx.lineCap = "round";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `700 ${12 * cs.dpr}px Inter, system-ui, sans-serif`;
  for (let i = kills.length - 1; i >= 0; i--) {
    const k = kills[i]!;
    if (k.tMs > nowMs) continue;
    if (k.tMs <= nowMs - LINE_MS) break;
    const a = 1 - (nowMs - k.tMs) / LINE_MS;
    const [vx, vy] = worldToScreen(view, cs, k.vx, k.vy);
    const col = teamColor(k.killerTeam);
    ctx.globalAlpha = a;
    if (k.kx != null && k.ky != null) {
      const [kx, ky] = worldToScreen(view, cs, k.kx, k.ky);
      ctx.strokeStyle = "rgba(0,0,0,0.55)";
      ctx.lineWidth = 4 * cs.dpr;
      ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(vx, vy); ctx.stroke();
      ctx.strokeStyle = col;
      ctx.lineWidth = 2 * cs.dpr;
      ctx.beginPath(); ctx.moveTo(kx, ky); ctx.lineTo(vx, vy); ctx.stroke();
      if ((k.dist ?? 0) >= LONG_SHOT_M) {
        const label = `${Math.round(k.dist!)} m`;
        const mx = (kx + vx) / 2, my = (ky + vy) / 2;
        ctx.lineWidth = 4 * cs.dpr;
        ctx.strokeStyle = "rgba(0,0,0,0.8)";
        ctx.strokeText(label, mx, my);
        ctx.fillStyle = "#fff";
        ctx.fillText(label, mx, my);
      }
    }
    // Where the victim fell: a cross in the colour of whoever did it.
    const s = 5 * cs.dpr;
    ctx.strokeStyle = col;
    ctx.lineWidth = 2.5 * cs.dpr;
    ctx.beginPath();
    ctx.moveTo(vx - s, vy - s); ctx.lineTo(vx + s, vy + s);
    ctx.moveTo(vx + s, vy - s); ctx.lineTo(vx - s, vy + s);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

// --- the pen -------------------------------------------------------------------------

function tracePath(ctx: CanvasRenderingContext2D, sh: Shape, view: ViewState, cs: Canvas): void {
  const p = sh.pts.map((q) => worldToScreen(view, cs, q.x, q.y));
  if (p.length < 2) return;
  ctx.beginPath();
  if (sh.tool === "circle") {
    ctx.arc(p[0]![0], p[0]![1], Math.hypot(p[1]![0] - p[0]![0], p[1]![1] - p[0]![1]), 0, Math.PI * 2);
    return;
  }
  ctx.moveTo(p[0]![0], p[0]![1]);
  for (let i = 1; i < p.length; i++) ctx.lineTo(p[i]![0], p[i]![1]);
  if (sh.tool === "arrow") {
    const [ax, ay] = p[0]!, [bx, by] = p[p.length - 1]!;
    const ang = Math.atan2(by - ay, bx - ax), head = 16 * cs.dpr;
    for (const d of [-0.45, 0.45]) {
      ctx.moveTo(bx, by);
      ctx.lineTo(bx - head * Math.cos(ang + d), by - head * Math.sin(ang + d));
    }
  }
}

function drawShapes(ctx: CanvasRenderingContext2D, shapes: Shape[], view: ViewState, cs: Canvas): void {
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const sh of shapes) {
    // A dark edge under the colour, so a yellow line reads on snow and on forest.
    tracePath(ctx, sh, view, cs);
    ctx.strokeStyle = "rgba(0,0,0,0.6)"; ctx.lineWidth = 6 * cs.dpr; ctx.stroke();
    ctx.strokeStyle = sh.color; ctx.lineWidth = 3.5 * cs.dpr; ctx.stroke();
  }
}

// --- the frame ---------------------------------------------------------------------

export function drawStreamLayers(ctx: CanvasRenderingContext2D, snap: Snapshot,
                                 view: ViewState, cs: Canvas, nowMs: number): void {
  drawn.view = view;
  const st = useStream.getState();
  if (!st.on) return;
  saveState(ctx);
  if (st.front) drawFront(ctx, snap, view, cs);
  if (st.hotspots || st.killLines) {
    const v = useViewerStore.getState();
    const kills = killsFor(v.replay.frames, v.replayKillTimeline);
    if (st.hotspots) drawHotspots(ctx, kills, nowMs, view, cs);
    if (st.killLines) drawKillLines(ctx, kills, nowMs, view, cs);
  }
  const shapes = draft.shape ? [...st.shapes, draft.shape] : st.shapes;
  if (shapes.length) drawShapes(ctx, shapes, view, cs);
  restoreState(ctx);
}
