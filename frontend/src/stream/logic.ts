// The streamer tools' arithmetic. Fork-only. Everything here is a pure function
// of what the recording holds; nothing touches the DOM, so the whole file is
// covered by logic.test.mts.

import type { KillFeedEntry, Snapshot } from "../state/types";
import type { MarkerKind, ReplayMarker } from "../state/replayMarkers";
import { sampleTickets, ticketsAt, type TicketPoint } from "../state/ticketSeries";

export type TimelineEntry = KillFeedEntry & { frameIdx: number };

const snapMs = (s: Snapshot | undefined | null) => Date.parse(s?.timestamp ?? "") || 0;
const asTeam = (t: number | null | undefined): 1 | 2 | null => (t === 1 ? 1 : t === 2 ? 2 : null);
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
export const shortFaction = (f: string | null | undefined) => (f ?? "").split("_")[0] || null;

// --- seeking -------------------------------------------------------------------

/**
 * The frame to show for a point on the match clock: the first at or after it,
 * or with "before" the last at or before it (recordings have holes, and a jump
 * meant to land ahead of a moment must not land on its far side).
 */
export function frameIndexAtMs(frames: readonly Snapshot[], count: number, target: number,
                               prefer: "after" | "before"): number {
  const last = Math.min(count, frames.length) - 1;
  if (last < 0) return 0;
  let lo = 0, hi = last;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (snapMs(frames[mid]) < target) lo = mid + 1; else hi = mid;
  }
  if (prefer === "before" && lo > 0 && snapMs(frames[lo]) > target) lo -= 1;
  return lo;
}

// --- kills with a place ----------------------------------------------------------

export interface KillGeo {
  tMs: number;
  /** Where the victim went down, world cm. */
  vx: number; vy: number;
  /** Where the killer stood; null for a suicide, a world cause or an unseen killer. */
  kx: number | null; ky: number | null;
  /** Metres. */
  dist: number | null;
  /** The victim's side. */
  team: 1 | 2 | null;
  killerTeam: 1 | 2 | null;
}
export interface KillState { upTo: number; out: KillGeo[] }
export const createKillState = (): KillState => ({ upTo: 0, out: [] });

// A soldier shot dead outright has no body in the frame that reports it.
const LOOK_BACK = 5;
function posOf(frames: readonly Snapshot[], idx: number, name: string) {
  for (let i = idx; i >= 0 && i > idx - LOOK_BACK; i--) {
    const p = frames[i]?.players?.find((pl) => pl.name === name)?.soldier?.position;
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return p;
  }
  return null;
}

/**
 * Give the kill feed's rows a place on the map. Incremental like the feed
 * itself: the timeline grows while a replay downloads, and `st` remembers how
 * far it has been read. A player going down and then dying is one kill here,
 * counted when they went down.
 */
export function extendKillGeo(st: KillState, frames: readonly Snapshot[],
                              timeline: readonly TimelineEntry[]): void {
  for (; st.upTo < timeline.length; st.upTo++) {
    const e = timeline[st.upTo]!;
    if (e.afterIncap) continue;
    const tMs = snapMs(frames[e.frameIdx]);
    const v = posOf(frames, e.frameIdx, e.victim);
    if (!tMs || !v) continue;
    const k = e.killer && !e.suicide ? posOf(frames, e.frameIdx, e.killer) : null;
    st.out.push({
      tMs, vx: v.x, vy: v.y, kx: k?.x ?? null, ky: k?.y ?? null,
      dist: e.hitDistance ?? (k ? Math.hypot(k.x - v.x, k.y - v.y) / 100 : null),
      team: asTeam(e.victimTeam), killerTeam: asTeam(e.killerTeam),
    });
  }
}

// --- hotspots --------------------------------------------------------------------

export interface Hotspot { x: number; y: number; n: number }

/**
 * Where the dying is right now: kills of the last `windowMs`, grouped when
 * they fall within `radiusCm` of a group's middle. `kills` is in time order.
 */
export function hotspots(kills: readonly KillGeo[], nowMs: number, windowMs = 45_000,
                         radiusCm = 12_000, min = 3): Hotspot[] {
  let lo = 0, hi = kills.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (kills[mid]!.tMs <= nowMs) lo = mid + 1; else hi = mid;
  }
  const groups: { sx: number; sy: number; n: number }[] = [];
  for (let i = lo - 1; i >= 0 && kills[i]!.tMs > nowMs - windowMs; i--) {
    const k = kills[i]!;
    const g = groups.find((c) => Math.hypot(c.sx / c.n - k.vx, c.sy / c.n - k.vy) <= radiusCm);
    if (g) { g.sx += k.vx; g.sy += k.vy; g.n++; } else groups.push({ sx: k.vx, sy: k.vy, n: 1 });
  }
  return groups.filter((g) => g.n >= min).map((g) => ({ x: g.sx / g.n, y: g.sy / g.n, n: g.n }));
}

// --- momentum ------------------------------------------------------------------

export interface Momentum {
  /** -1..1; positive means team 1 has the upper hand. */
  lead: number;
  /** Tickets lost per minute, lately. */
  rate1: number; rate2: number;
  /** At these rates, when the first side runs out; null while nobody is losing. */
  endInMs: number | null;
  loser: 1 | 2 | null;
}

// Below this many tickets a minute (both sides together) the difference
// between them is noise: one death must not throw the bar to one end.
const RATE_FLOOR = 4;

/** Who is ahead right now: mostly who is bleeding slower, a little who holds more flags. */
export function momentum(series: readonly TicketPoint[], nowMs: number,
                         flags: { t1: number; t2: number }, windowMs = 180_000): Momentum | null {
  const now1 = ticketsAt(series, 1, nowMs), now2 = ticketsAt(series, 2, nowMs);
  if (now1 == null || now2 == null) return null;
  const minutes = windowMs / 60_000;
  const rate = (team: 1 | 2, now: number) =>
    Math.max(0, ((ticketsAt(series, team, nowMs - windowMs) ?? now) - now) / minutes);
  const rate1 = rate(1, now1), rate2 = rate(2, now2);
  const rateTerm = (rate2 - rate1) / Math.max(rate1 + rate2, RATE_FLOOR);
  const flagTerm = (flags.t1 - flags.t2) / Math.max(flags.t1 + flags.t2, 1);
  const end1 = rate1 > 0 ? now1 / rate1 : Infinity;
  const end2 = rate2 > 0 ? now2 / rate2 : Infinity;
  const end = Math.min(end1, end2);
  return {
    lead: clamp(0.7 * rateTerm + 0.3 * flagTerm, -1, 1), rate1, rate2,
    endInMs: Number.isFinite(end) ? end * 60_000 : null,
    loser: Number.isFinite(end) ? (end1 <= end2 ? 1 : 2) : null,
  };
}

/**
 * The span a ticket graph is drawn over: the counts this match actually had,
 * with some air below. Drawn from zero, both lines hug the top edge and a
 * thirty-ticket collapse is three pixels tall.
 */
export function ticketRange(series: readonly TicketPoint[]): [number, number] {
  const vals = series.flatMap((p) => [p.t1, p.t2]).filter((v): v is number => v != null);
  if (!vals.length) return [0, 1];
  const hi = Math.max(...vals), min = Math.min(...vals);
  const lo = Math.max(0, min - Math.max(10, (hi - min) * 0.4));
  return [lo, Math.max(hi, lo + 1)];
}

// --- highlights ------------------------------------------------------------------

// A capture always weighs 1, so on weight alone a reel would be captures and
// nothing else. A big collapse or a tank outranks one; a jeep does not.
const KIND_SCORE: Record<MarkerKind, number> = { tickets: 1, vehicle: 0.9, radio: 0.85, cap: 0.8 };

/**
 * The moments worth a highlight reel: the biggest first, never two within
 * `minGapMs` (they would be the same fight twice), at most half of them of
 * one kind while other kinds are left, and returned in the order they happened.
 */
export function pickHighlights(markers: readonly ReplayMarker[], max = 8,
                               minGapMs = 45_000): ReplayMarker[] {
  const score = (m: ReplayMarker) => m.weight * KIND_SCORE[m.kind];
  const ranked = [...markers].sort((a, b) => score(b) - score(a) || b.tMs - a.tMs);
  const out: ReplayMarker[] = [];
  const perKind = Math.ceil(max / 2);
  for (const capped of [true, false]) {
    for (const m of ranked) {
      if (out.length >= max) break;
      if (out.includes(m) || out.some((x) => Math.abs(x.tMs - m.tMs) < minGapMs)) continue;
      if (capped && out.filter((x) => x.kind === m.kind).length >= perKind) continue;
      out.push(m);
    }
  }
  return out.sort((a, b) => a.tMs - b.tMs);
}

/** A moment as a sentence for the stream. `side` is the faction it happened to. */
export function momentText(m: ReplayMarker, side: string): string {
  switch (m.kind) {
    case "cap": return `${side} ${m.capture === "taken" ? "erobert" : "verliert"} ${m.subject}`;
    case "radio": return `${side} verliert ein FOB-Radio`;
    case "vehicle": return `${m.subject} (${side}) zerstört`;
    case "tickets": return `${side} verliert ${m.amount ?? 0} Tickets in einer Minute`;
  }
}

// --- a link to a moment ------------------------------------------------------------

export interface MomentView { zoom: number; panX: number; panY: number }

/** The query parameters that open a replay at a time and a camera. */
export function momentQuery(m: { tSec: number } & MomentView): { t: string; cam: string } {
  return {
    t: String(Math.round(m.tSec)),
    cam: `${+m.zoom.toFixed(2)},${Math.round(m.panX)},${Math.round(m.panY)}`,
  };
}

/** Read them back. A link is typed by strangers: anything odd is dropped, not trusted. */
export function parseMoment(q: URLSearchParams): { tSec: number; view?: MomentView } | null {
  const raw = q.get("t");
  const tSec = raw ? Number(raw) : NaN;
  if (!Number.isFinite(tSec) || tSec < 0) return null;
  const c = (q.get("cam") ?? "").split(",").map(Number);
  // The wheel's own zoom limits (MapCanvas).
  const sane = c.length === 3 && c.every(Number.isFinite) && c[0]! >= 0.2 && c[0]! <= 40;
  return { tSec, view: sane ? { zoom: c[0]!, panX: c[1]!, panY: c[2]! } : undefined };
}

// --- bookmarks ---------------------------------------------------------------------

/** A moment the streamer marked: the match clock (epoch ms) and the camera. */
export interface Bookmark extends MomentView { tMs: number }

/**
 * Bookmarks live on the wall clock, not on a recording id, because the live
 * round and the finished recording of it have different ids: whichever
 * recording covers the time shows the mark.
 */
export const bookmarksIn = (all: readonly Bookmark[], startMs: number, endMs: number): Bookmark[] =>
  all.filter((b) => b.tMs >= startMs && b.tMs <= endMs).sort((a, b) => a.tMs - b.tMs);

// --- territory ---------------------------------------------------------------------

export interface Source { x: number; y: number; team: number | null; weight?: number }
export interface Bounds { minX: number; minY: number; maxX: number; maxY: number }

/**
 * Who holds which ground, on an n x n grid over `b`: per cell -1..1, positive
 * for team 1, fading to 0 where nobody is. Each source spreads a bell of
 * `radiusCm` around itself; the front is where the sign changes.
 */
export function territory(src: readonly Source[], b: Bounds, n = 48,
                          radiusCm = 15_000): Float32Array {
  const out = new Float32Array(n * n);
  const cw = (b.maxX - b.minX) / n, ch = (b.maxY - b.minY) / n;
  const r2 = radiusCm * radiusCm;
  for (let cy = 0; cy < n; cy++) {
    for (let cx = 0; cx < n; cx++) {
      const x = b.minX + (cx + 0.5) * cw, y = b.minY + (cy + 0.5) * ch;
      let i1 = 0, i2 = 0;
      for (const s of src) {
        const d2 = (s.x - x) * (s.x - x) + (s.y - y) * (s.y - y);
        if (d2 > 9 * r2) continue;
        const w = (s.weight ?? 1) * Math.exp(-d2 / r2);
        if (s.team === 1) i1 += w; else if (s.team === 2) i2 += w;
      }
      const total = i1 + i2;
      out[cy * n + cx] = total > 0 ? ((i1 - i2) / total) * Math.min(1, total) : 0;
    }
  }
  return out;
}

// --- the end card --------------------------------------------------------------------

export interface TeamLine { id: 1 | 2; name: string; tickets: number | null; kills: number; deaths: number }
export interface Mvp { id: string; label: string; name: string; value: string; team: 1 | 2 | null }
export interface EndCard {
  /** "Narva · RAAS" */
  map: string;
  durationMs: number;
  /** The round is over; otherwise this is a standing. */
  final: boolean;
  winner: 1 | 2 | null;
  teams: [TeamLine, TeamLine];
  mvps: Mvp[];
  series: TicketPoint[];
}

const inPlay = (s: Snapshot | undefined) => s?.gameState?.matchState === "InProgress";
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

/** Everything the end card shows, from the frames held and the kill feed. */
export function endCardData(frames: readonly Snapshot[], count: number,
                            timeline: readonly TimelineEntry[]): EndCard | null {
  const n = Math.min(count, frames.length);
  if (!n) return null;
  let lastPlay = n - 1;
  while (lastPlay > 0 && !inPlay(frames[lastPlay])) lastPlay--;
  const end = frames[lastPlay]!;
  const team = (id: 1 | 2): TeamLine => {
    const t = (end.teams ?? []).find((x) => x.id === id);
    return { id, name: shortFaction(t?.factionId) ?? `Team ${id}`,
             tickets: typeof t?.tickets === "number" ? t.tickets : null,
             kills: num(t?.kills), deaths: num(t?.deaths) };
  };
  const teams: [TeamLine, TeamLine] = [team(1), team(2)];
  const d = (teams[0].tickets ?? 0) - (teams[1].tickets ?? 0);

  // Counters only grow, so a player's best over the match is their total, and
  // taking it over a few hundred frames keeps whoever left before the end.
  type Row = { name: string; team: 1 | 2 | null; n: Record<string, number> };
  const best = new Map<string, Row>();
  const stride = Math.max(1, Math.floor(n / 400));
  const read = (f: Snapshot) => {
    for (const p of f.players ?? []) {
      const key = p.eosId || p.name;
      if (!key || !p.name) continue;
      const row: Row = best.get(key) ?? { name: p.name, team: asTeam(p.teamId), n: {} };
      const keep = (id: string, v: unknown) => { row.n[id] = Math.max(row.n[id] ?? 0, num(v)); };
      keep("kills", p.stats?.["kills"]);
      keep("revives", p.stats?.["revivedPoints"]);
      keep("vehicleKills", p.stats?.["vehicleKills"]);
      keep("score", p.score);
      best.set(key, row);
    }
  };
  for (let i = 0; i < n; i += stride) read(frames[i]!);
  read(frames[n - 1]!);

  const mvps: Mvp[] = [];
  const top = (id: string, label: string, unit = "") => {
    let win: Row | null = null;
    for (const r of best.values()) if (r.n[id]! > 0 && (!win || r.n[id]! > win.n[id]!)) win = r;
    if (win) mvps.push({ id, label, name: win.name, value: `${win.n[id]}${unit}`, team: win.team });
  };
  top("score", "Höchste Punktzahl", " Pkt.");
  top("kills", "Meiste Kills");
  top("revives", "Bester Sanitäter", " Pkt.");
  top("vehicleKills", "Fahrzeugjäger");

  let long: TimelineEntry | null = null;
  const mounted = new Map<string, { n: number; team: 1 | 2 | null }>();
  for (const e of timeline) {
    if (!e.killer || e.tk || e.suicide) continue;
    if (e.hitDistance != null && e.hitDistance > (long?.hitDistance ?? 0)) long = e;
    if (e.killerVehicleClass && !e.afterIncap) {
      const g = mounted.get(e.killer) ?? { n: 0, team: asTeam(e.killerTeam) };
      g.n++;
      mounted.set(e.killer, g);
    }
  }
  if (long) mvps.push({ id: "longshot", label: "Weitester Schuss", name: long.killer!,
                        value: `${Math.round(long.hitDistance!)} m`, team: asTeam(long.killerTeam) });
  const gunner = [...mounted.entries()].sort((a, b) => b[1].n - a[1].n)[0];
  if (gunner) mvps.push({ id: "gunner", label: "Bester Fahrzeugschütze", name: gunner[0],
                          value: String(gunner[1].n), team: gunner[1].team });

  return {
    map: [end.gameState?.mapName, end.gameState?.gameModeName].filter(Boolean).join(" · "),
    durationMs: Math.max(0, snapMs(frames[n - 1]) - snapMs(frames[0])),
    final: lastPlay < n - 1,
    winner: d > 0 ? 1 : d < 0 ? 2 : null,
    teams, mvps,
    series: sampleTickets(frames, n, 200),
  };
}
