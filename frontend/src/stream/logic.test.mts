// The streamer tools' arithmetic: where the kills were, where the fighting is,
// who is ahead, which moments make the reel, and what a shared link carries.

import {
  bookmarksIn, createKillState, endCardData, extendKillGeo, frameIndexAtMs, hotspots,
  momentQuery, momentText, momentum, parseMoment, pickHighlights, territory, ticketRange,
  type Bookmark, type TimelineEntry,
} from "./logic.ts";
import type { ReplayMarker } from "../state/replayMarkers.ts";
import type { TicketPoint } from "../state/ticketSeries.ts";
import type { Snapshot } from "../state/types.ts";

let passed = 0, failed = 0;
function ok(cond: unknown, msg: string) {
  if (cond) passed++;
  else { failed++; console.error("FAIL:", msg); }
}
const near = (a: number, b: number, eps = 1e-6) => Math.abs(a - b) <= eps;

const T0 = Date.parse("2026-12-25T18:00:00Z");
const M = 100;            // world units are cm
const player = (name: string, team: number, x: number | null, y = 0,
                stats: Record<string, number> = {}, score = 0) => ({
  name, eosId: name, playerId: null, teamId: team, score, stats,
  soldier: x == null ? null : { position: { x, y, z: 0 }, health: 100 },
});
const frame = (sec: number, players: unknown[], t1 = 300, t2 = 300,
               state = "InProgress", zones: unknown[] = []) => ({
  timestamp: new Date(T0 + sec * 1000).toISOString(),
  gameState: { matchState: state, mapName: "Narva", gameModeName: "RAAS" },
  teams: [{ id: 1, tickets: t1, factionId: "USMC_LO_Motorized", kills: 40, deaths: 31 },
          { id: 2, tickets: t2, factionId: "RGF_LO_Mechanized", kills: 31, deaths: 40 }],
  players, captureZones: zones,
}) as unknown as Snapshot;
const kill = (frameIdx: number, killer: string | null, victim: string,
              extra: Partial<TimelineEntry> = {}) => ({
  id: `${frameIdx}:${victim}`, killer, victim, killerTeam: 1, victimTeam: 2,
  hitDistance: null, headshot: false, wounded: true, tk: false, suicide: false,
  killerVehicleClass: null, ...extra, frameIdx,
}) as TimelineEntry;

// --- seeking -------------------------------------------------------------------
{
  const fr = [0, 2, 4, 6].map((s) => frame(s, []));
  ok(frameIndexAtMs(fr, 4, T0 + 3000, "after") === 2, "between two frames, 'after' lands on the later one");
  ok(frameIndexAtMs(fr, 4, T0 + 3000, "before") === 1, "and 'before' on the earlier one");
  ok(frameIndexAtMs(fr, 4, T0 + 4000, "before") === 2, "a frame hit exactly is that frame either way");
  ok(frameIndexAtMs(fr, 4, T0 + 99_000, "after") === 3, "past the end is the last frame");
  ok(frameIndexAtMs(fr, 4, T0 - 5000, "before") === 0, "before the start is the first");
  ok(frameIndexAtMs(fr, 2, T0 + 99_000, "after") === 1, "never past the count the store has published");
}

// --- kills with a place ----------------------------------------------------------
{
  const a = player("Anna", 1, 0), b = player("Boris", 2, 300 * M);
  const gone = player("Boris", 2, null);
  const fr = [frame(0, [a, b]), frame(2, [a, b]), frame(4, [a, gone]), frame(6, [a, gone])];
  const tl = [
    kill(1, "Anna", "Boris", { hitDistance: 312 }),
    kill(2, "Anna", "Boris", { wounded: false, afterIncap: true }),
    kill(2, "Anna", "Boris", { wounded: false }),
    kill(3, "Anna", "Niemand"),
  ];
  const st = createKillState();
  extendKillGeo(st, fr, tl);
  ok(st.out.length === 2, `the death after an incap is the same kill, and a victim nobody saw has no place (${st.out.length})`);
  const k = st.out[0]!;
  ok(k.tMs === T0 + 2000 && k.vx === 300 * M && k.kx === 0, "a kill sits at its frame's time, between killer and victim");
  ok(k.dist === 312 && k.team === 2 && k.killerTeam === 1, "the game's own hit distance wins, and the victim's side is kept");
  const late = st.out[1]!;
  ok(late.vx === 300 * M && near(late.dist!, 300), "a victim whose body is gone is placed where it last stood, the distance measured");

  // Fed in two pieces — the timeline grows while a replay downloads.
  const st2 = createKillState();
  extendKillGeo(st2, fr, tl.slice(0, 1));
  extendKillGeo(st2, fr, tl);
  ok(JSON.stringify(st2.out) === JSON.stringify(st.out), "the same kills whether the timeline came at once or in pieces");
}

// --- hotspots --------------------------------------------------------------------
{
  const at = (sec: number, x: number, y: number) =>
    ({ tMs: T0 + sec * 1000, vx: x, vy: y, kx: null, ky: null, dist: null, team: 1 as const,
       killerTeam: 2 as const });
  const kills = [
    at(10, 0, 0), at(11, 0, 0), at(12, 0, 0),                 // long over
    at(100, 50_000, 50_000), at(105, 52_000, 51_000),         // the fight ...
    at(110, 51_000, 49_000),
    at(112, 300_000, 0),                                       // one stray
    at(118, 49_000, 50_500),                                   // ... still going
    at(130, 90_000, 0), at(131, 90_000, 0), at(132, 90_000, 0), // not yet
  ];
  const now = T0 + 120_000;
  const hs = hotspots(kills, now);
  ok(hs.length === 1 && hs[0]!.n === 4, `one fight of four, not the past, the future or the stray (${JSON.stringify(hs)})`);
  ok(near(hs[0]!.x, 50_500) && near(hs[0]!.y, 50_125), "placed at the middle of its kills");
  ok(hotspots(kills.slice(3, 5), now).length === 0, "two kills are not a fight");
}

// --- momentum ------------------------------------------------------------------
{
  const series = (loss1: number, loss2: number, from = 300): TicketPoint[] => {
    const out: TicketPoint[] = [];
    for (let s = 0; s <= 180; s += 4)
      out.push({ tMs: T0 + s * 1000, t1: from - (loss1 * s) / 180, t2: from - (loss2 * s) / 180 });
    return out;
  };
  const now = T0 + 180_000;
  const m = momentum(series(30, 6, 130), now, { t1: 2, t2: 2 })!;
  ok(near(m.rate1, 10, 0.01) && near(m.rate2, 2, 0.01), `tickets lost per minute over the last three (${m.rate1}, ${m.rate2})`);
  ok(m.lead < -0.4, `the side losing five times as fast is behind (${m.lead})`);
  ok(m.loser === 1 && near(m.endInMs!, 10 * 60_000, 1000), `100 tickets at ten a minute are gone in ten minutes (${m.endInMs})`);

  const calm = momentum(series(0, 0), now, { t1: 3, t2: 1 })!;
  ok(calm.lead > 0 && calm.endInMs === null && calm.loser === null, "nobody losing: the flags alone lean it, and no end is in sight");
  const nudge = momentum(series(1, 0), now, { t1: 2, t2: 2 })!;
  ok(Math.abs(nudge.lead) < 0.2, `a single ticket does not swing the bar (${nudge.lead})`);
  ok(momentum([], now, { t1: 0, t2: 0 }) === null, "no tickets known, no bar");
  ok(m.lead >= -1 && m.lead <= 1, "the lead stays inside -1..1");
}

// --- the range a ticket graph is drawn over ----------------------------------------
{
  const pts: TicketPoint[] = [{ tMs: 0, t1: 300, t2: 300 }, { tMs: 1, t1: 240, t2: null },
                              { tMs: 2, t1: 220, t2: 180 }];
  const [lo, hi] = ticketRange(pts);
  ok(hi === 300 && lo < 180 && lo > 120, `from a little under the lowest count to the highest (${lo}, ${hi})`);
  const flat = ticketRange([{ tMs: 0, t1: 300, t2: 300 }]);
  ok(flat[1] > flat[0], "a match nobody has lost a ticket in still has a height to draw in");
  ok(ticketRange([{ tMs: 0, t1: 4, t2: 30 }])[0] === 0, "never below zero");
}

// --- highlights ------------------------------------------------------------------
{
  const mk = (sec: number, weight: number, kind: ReplayMarker["kind"] = "vehicle"): ReplayMarker =>
    ({ key: `${kind}:${sec}`, kind, tMs: T0 + sec * 1000, team: 1, subject: "T-72B3", weight });
  const all = [
    mk(60, 0.4), mk(200, 1, "cap"), mk(210, 0.5), mk(400, 0.9, "radio"), mk(600, 0.7),
    mk(800, 0.35), mk(1000, 1, "cap"), mk(1200, 0.6, "tickets"), mk(1400, 0.8),
    mk(1600, 0.45), mk(1800, 1, "cap"), mk(2000, 0.38),
  ];
  const picked = pickHighlights(all, 8, 45_000);
  ok(picked.length === 8, `no more than asked for (${picked.length})`);
  ok(picked.every((m, i) => i === 0 || m.tMs > picked[i - 1]!.tMs), "in the order they happened");
  ok(!picked.some((m) => m.key === "vehicle:210"), "of two moments seconds apart only the bigger one is shown");
  ok(!picked.some((m) => m.key === "vehicle:800"), "the smallest moments are the ones left out");
  ok(pickHighlights(all.slice(0, 2), 8, 45_000).length === 2, "a quiet match shows what it has");

  // Every capture weighs the same, and a long RAAS round has a dozen.
  const caps = Array.from({ length: 10 }, (_, i) => mk(100 + i * 200, 1, "cap"));
  const mixed = pickHighlights([...caps, mk(150, 0.5), mk(950, 0.5)], 6, 45_000);
  ok(mixed.filter((m) => m.kind === "vehicle").length === 2,
     "a match full of captures still shows its other moments");
  ok(mixed.filter((m) => m.kind === "cap").every((m) => m.tMs >= T0 + 1300_000),
     "and of equal captures the later, deciding ones");
  ok(pickHighlights(caps, 6, 45_000).length === 6, "with nothing else to show, captures fill the reel");
}
{
  const base = { key: "k", tMs: T0, team: 1 as const, weight: 1 };
  ok(momentText({ ...base, kind: "cap", subject: "Kirche", capture: "taken" }, "USMC") === "USMC erobert Kirche", "a flag taken");
  ok(momentText({ ...base, kind: "cap", subject: "Kirche", capture: "lost" }, "USMC") === "USMC verliert Kirche", "a flag lost");
  ok(momentText({ ...base, kind: "vehicle", subject: "T-72B3" }, "RGF") === "T-72B3 (RGF) zerstört", "a vehicle");
  ok(momentText({ ...base, kind: "radio", subject: "FOB radio" }, "RGF") === "RGF verliert ein FOB-Radio", "a radio");
  ok(momentText({ ...base, kind: "tickets", subject: "", amount: 31 }, "RGF") === "RGF verliert 31 Tickets in einer Minute", "a collapse");
}

// --- a link to a moment ------------------------------------------------------------
{
  const q = momentQuery({ tSec: 754.4, zoom: 2.5, panX: -1234.6, panY: 800 });
  ok(q.t === "754" && q.cam === "2.5,-1235,800", `whole seconds and whole centimetres (${JSON.stringify(q)})`);
  const back = parseMoment(new URLSearchParams(q))!;
  ok(back.tSec === 754 && back.view!.zoom === 2.5 && back.view!.panX === -1235 && back.view!.panY === 800, "and back again");
  ok(parseMoment(new URLSearchParams("id=x")) === null, "an ordinary replay link is not a moment");
  ok(parseMoment(new URLSearchParams("t=abc")) === null && parseMoment(new URLSearchParams("t=-5")) === null, "a time that is not one is ignored");
  const noCam = parseMoment(new URLSearchParams("t=30&cam=2,x,1"))!;
  ok(noCam.tSec === 30 && noCam.view === undefined, "a broken camera still opens at the time");
  ok(parseMoment(new URLSearchParams("t=30&cam=9999,0,0"))!.view === undefined, "a zoom the wheel could not reach is not taken from a link");
}

// --- bookmarks ---------------------------------------------------------------------
{
  const bm = (sec: number): Bookmark => ({ tMs: T0 + sec * 1000, zoom: 1, panX: 0, panY: 0 });
  const all = [bm(500), bm(-10), bm(100), bm(4000)];
  const mine = bookmarksIn(all, T0, T0 + 2400_000);
  ok(mine.length === 2 && mine[0]!.tMs === T0 + 100_000, "only this match's bookmarks, in time order");
}

// --- territory ---------------------------------------------------------------------
{
  const b = { minX: 0, minY: 0, maxX: 80_000, maxY: 80_000 };
  const src = [
    ...[0, 1, 2].map((i) => ({ x: 10_000, y: 38_000 + i * 2000, team: 1 })),
    ...[0, 1, 2].map((i) => ({ x: 70_000, y: 38_000 + i * 2000, team: 2 })),
  ];
  const n = 8;
  const g = territory(src, b, n);
  const cell = (cx: number, cy: number) => g[cy * n + cx]!;
  ok(g.length === n * n, "one value per cell");
  ok(cell(1, 4) > 0.5 && cell(6, 4) < -0.5, `each side colours the ground it stands on (${cell(1, 4)}, ${cell(6, 4)})`);
  ok(Math.abs(cell(1, 0)) < 0.05, `ground far from everyone belongs to nobody (${cell(1, 0)})`);
  ok(near(cell(3, 4), -cell(4, 4), 1e-3), "and the middle is split evenly");
  const flag = territory([{ x: 40_000, y: 40_000, team: 2, weight: 6 }], b, n);
  ok(flag[4 * n + 4]! < -0.5, "a held flag colours its surroundings on its own");
}

// --- the end card --------------------------------------------------------------------
{
  const anna = (k: number) => player("Anna", 1, 0, 0, { kills: k, revivedPoints: 0, vehicleKills: 2 }, 900);
  const boris = player("Boris", 2, 100, 0, { kills: 4, revivedPoints: 350, vehicleKills: 0 }, 1400);
  const clara = player("Clara", 1, 200, 0, { kills: 22, revivedPoints: 10, vehicleKills: 0 }, 700);
  const fr = [
    frame(0, [anna(0), boris, clara], 300, 300),
    frame(600, [anna(9), boris, clara], 180, 140),
    frame(1200, [anna(15), boris], 90, 12),          // Clara has left
    frame(1260, [anna(15), boris], 0, 0, "WaitingPostMatch"),
  ];
  const tl = [
    kill(1, "Anna", "Boris", { hitDistance: 640, killerVehicleClass: "BP_LAV25_C" }),
    kill(1, "Anna", "Boris", { killerVehicleClass: "BP_LAV25_C" }),
    kill(2, "Clara", "Boris", { hitDistance: 120 }),
    kill(2, "Boris", "Anna", { hitDistance: 900, tk: true, killerTeam: 2, victimTeam: 2 }),
  ];
  const c = endCardData(fr, fr.length, tl)!;
  ok(c.final && c.winner === 1, "over, and the side with tickets left has won");
  ok(c.teams[0].tickets === 90 && c.teams[1].tickets === 12 && c.teams[0].name === "USMC",
     "the tickets of the last frame of play, not the reset ones after it");
  ok(c.map === "Narva · RAAS" && c.durationMs === 1260_000, "what was played, and for how long");
  const mvp = (id: string) => c.mvps.find((m) => m.id === id);
  ok(mvp("kills")?.name === "Clara" && mvp("kills")?.value === "22", "the most kills counts someone who left early");
  ok(mvp("score")?.name === "Boris", "the highest score");
  ok(mvp("revives")?.name === "Boris" && mvp("vehicleKills")?.name === "Anna", "medic and vehicle hunter");
  ok(mvp("longshot")?.name === "Anna" && mvp("longshot")?.value === "640 m", "the longest shot, and a team kill is not one");
  ok(mvp("gunner")?.name === "Anna" && mvp("gunner")?.value === "2", "kills from inside a vehicle");
  ok(c.series.length >= 3, "with the ticket lines to draw");

  const running = endCardData(fr.slice(0, 2), 2, [])!;
  ok(!running.final && running.winner === 1, "still running: a standing, with whoever leads");
  ok(!running.mvps.some((m) => m.id === "longshot" || m.id === "gunner"), "a category nobody scored in is left off");
  ok(endCardData([], 0, []) === null, "no frames, no card");
}

console.log(`stream logic: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
