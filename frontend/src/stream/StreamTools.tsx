// The streamer tools: one Stream button, and behind it everything a caster
// needs to put the map on air. Fork-only. Mounted once in the stage (App.tsx);
// the drawing on the map itself is in layers.ts, the arithmetic in logic.ts.
// The player stays the regular replay player: these tools read its store and
// drive it through the same store actions its own controls use.

import { useEffect, useMemo, useRef, useState } from "react";
import { useViewerStore } from "../state/viewerStore";
import { isLiveId } from "../api/recordings";
import { sampleTickets } from "../state/ticketSeries";
import { flyTo } from "../canvas/flyTo";
import { screenToWorld } from "../canvas/worldToScreen";
import { teamColor } from "../canvas/draw";
import type { ReplayMarker } from "../state/replayMarkers";
import {
  bookmarksIn, endCardData, momentQuery, momentText, momentum, parseMoment,
  pickHighlights, shortFaction, ticketRange,
} from "./logic";
import { draft, drawn } from "./layers";
import { drawEndCard } from "./endCard";
import {
  addBookmark, applyView, fmtClock, matchSpan, note, PEN_COLORS, playheadMs, seekToMs,
  setStreamOn, useStream, type Overlay, type PenTool, type Toggle,
} from "./streamStore";
import "./stream.css";

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function sideName(team: 1 | 2 | null): string {
  const f = useViewerStore.getState().replay.frames[0];
  return shortFaction(f?.teams?.find((t) => t.id === team)?.factionId)
    ?? (team ? `Team ${team}` : "Neutral");
}

// --- links -------------------------------------------------------------------------

function pageUrl(): URL {
  const u = new URL(window.location.href);
  for (const k of ["t", "cam", "stream", "overlay"]) u.searchParams.delete(k);
  return u;
}

/** This replay, at this second, with this camera: for the chat. */
function momentUrl(): string | null {
  const r = useViewerStore.getState().replay;
  if (!r.id || isLiveId(r.id)) return null;
  const u = pageUrl();
  u.searchParams.set("mode", "replay");
  u.searchParams.set("id", r.id);
  const q = momentQuery({ tSec: (playheadMs() - matchSpan().startMs) / 1000,
                          ...useViewerStore.getState().view });
  u.searchParams.set("t", q.t);
  u.searchParams.set("cam", q.cam);
  return u.toString();
}

/** What an OBS browser source opens: the clean feed, or one element on a clear page. */
function obsUrl(what: "clean" | Overlay): string {
  const u = pageUrl();
  if (what === "clean") u.searchParams.set("stream", "clean");
  else u.searchParams.set("overlay", what);
  return u.toString();
}

// --- once, at the door ---------------------------------------------------------------

let booted = false;

/**
 * A link to a moment opens at its time and camera, for whoever follows it:
 * this is the one thing here that works without the Stream button. An OBS
 * link also starts playing, because nobody can press play inside a browser
 * source.
 */
function useBoot(): void {
  useEffect(() => {
    if (booted) return;
    booted = true;
    const st = useStream.getState();
    const moment = parseMoment(new URLSearchParams(window.location.search));
    const autoplay = st.clean || st.overlay !== null;
    if (st.overlay === "killfeed") useViewerStore.setState({ killFeedVisible: true });
    if (!moment && !autoplay) return;
    let unsub = () => {};
    const apply = () => {
      const r = useViewerStore.getState().replay;
      // The match's own start comes from the server a moment after the frames.
      if (!r.frameCount || !(r.matchStartMs || !r.loading)) return;
      unsub();
      if (isLiveId(r.id)) return;
      if (moment) {
        seekToMs((r.matchStartMs || r.startMs) + moment.tSec * 1000, "before");
        if (moment.view) applyView(moment.view);
        const u = new URL(window.location.href);
        u.searchParams.delete("t");
        u.searchParams.delete("cam");
        window.history.replaceState(null, "", u.toString());
      }
      if (autoplay) {
        useViewerStore.getState().setReplay((x) => ({ ...x, playing: true,
                                                      baseWallMs: 0, baseSnapMs: 0 }));
      }
    };
    unsub = useViewerStore.subscribe(apply);
    apply();
  }, []);
}

// The page-wide switches stream.css hangs its rules on. Kept on <html> by a
// plain subscription, not by a component: an OBS overlay link has to make the
// page transparent before there is a stage to mount anything in.
function rootClasses(): void {
  const s = useStream.getState();
  const c = document.documentElement.classList;
  c.toggle("stream-clean", s.on && s.clean);
  c.toggle("stream-pen", s.on && s.pen !== null);
  c.toggle("stream-timelapse", s.on && s.reel?.kind === "timelapse");
  c.toggle("stream-overlay", s.overlay !== null);
  c.toggle("stream-overlay-killfeed", s.overlay === "killfeed");
  c.toggle("stream-overlay-tickets", s.overlay === "tickets");
}
useStream.subscribe(rootClasses);
rootClasses();

// --- keys --------------------------------------------------------------------------

function useKeys(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = el?.tagName === "TEXTAREA"
        || (el?.tagName === "INPUT" && (el as HTMLInputElement).type !== "range");
      if (typing) return;
      const s = useStream.getState();
      if (e.key === "Escape") {
        // One thing per press, the topmost first.
        if (s.endCard) useStream.setState({ endCard: false });
        else if (s.reel) useStream.setState({ reel: null });
        else if (s.pen) useStream.setState({ pen: null });
        else if (s.clean) useStream.setState({ clean: false });
      } else if ((e.key === "b" || e.key === "B") && !e.ctrlKey && !e.metaKey) {
        addBookmark();
      } else if ((e.key === "z" || e.key === "Z") && (e.ctrlKey || e.metaKey) && s.shapes.length) {
        e.preventDefault();
        useStream.setState({ shapes: s.shapes.slice(0, -1) });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
}

// --- the pen ------------------------------------------------------------------------

/**
 * While a pen tool is picked, a left drag on the map draws and does not pan.
 * The press is taken on the stage in the capture phase, before the map's own
 * handler sees it; the wheel and the right-drag ruler are left alone, so the
 * map still zooms and measures under the pen.
 */
function usePen(): void {
  const pen = useStream((s) => s.pen);
  useEffect(() => {
    const stage = document.getElementById("stage");
    const cv = document.getElementById("map") as HTMLCanvasElement | null;
    if (!pen || !stage || !cv) return;
    const world = (e: MouseEvent) => {
      const rect = cv.getBoundingClientRect();
      const [x, y] = screenToWorld(drawn.view ?? useViewerStore.getState().view,
        { width: cv.clientWidth, height: cv.clientHeight },
        e.clientX - rect.left, e.clientY - rect.top);
      return { x, y };
    };
    const down = (e: MouseEvent) => {
      if (e.target !== cv || e.button !== 0 || e.shiftKey) return;
      e.stopPropagation();
      e.preventDefault();
      const p = world(e);
      draft.shape = { tool: pen, color: useStream.getState().penColor, pts: [p, { ...p }] };
    };
    const move = (e: MouseEvent) => {
      const sh = draft.shape;
      if (!sh) return;
      if (sh.tool === "free") sh.pts.push(world(e));
      else sh.pts[1] = world(e);
    };
    const up = () => {
      const sh = draft.shape;
      draft.shape = null;
      if (!sh) return;
      const a = sh.pts[0]!, b = sh.pts[sh.pts.length - 1]!;
      if (sh.pts.length <= 2 && a.x === b.x && a.y === b.y) return;   // a click, not a stroke
      useStream.setState((s) => ({ shapes: [...s.shapes, sh] }));
    };
    stage.addEventListener("mousedown", down, true);
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
    return () => {
      stage.removeEventListener("mousedown", down, true);
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      draft.shape = null;
    };
  }, [pen]);
}

// --- highlight reel and time-lapse ----------------------------------------------------

const REEL_LEAD_MS = 10_000;     // each highlight: ten seconds up to its moment ...
const REEL_TAIL_MS = 5_000;      // ... and five after it
const LAPSE_WALL_MS = 75_000;    // a time-lapse runs about this long, whatever the match

function useReel(): void {
  const kind = useStream((s) => s.reel?.kind ?? null);
  useEffect(() => {
    if (!kind) return;
    const viewer = useViewerStore.getState();
    const before = { speed: viewer.replay.speed, front: useStream.getState().front };
    const stop = () => useStream.setState({ reel: null });
    const play = (speed: number) => useViewerStore.getState().setReplay(
      (r) => ({ ...r, speed, playing: true, baseWallMs: 0, baseSnapMs: 0 }));
    const { startMs, endMs } = matchSpan();
    let timer = 0;

    if (kind === "timelapse") {
      const speed = Math.round(clamp((endMs - startMs) / LAPSE_WALL_MS, 8, 64));
      useStream.setState({ front: true });
      viewer.resetView();
      seekToMs(startMs);
      play(speed);
      timer = window.setInterval(() => {
        const r = useViewerStore.getState().replay;
        if (!r.playing && !r.loading && r.currentIdx >= r.frameCount - 1) stop();
      }, 300);
    } else {
      const moments = pickHighlights(viewer.replay.markers);
      if (!moments.length) {
        note("Keine Highlights in dieser Runde gefunden");
        stop();
        return;
      }
      let i = -1;
      const next = () => {
        const m = moments[++i];
        if (!m) { stop(); return; }
        useStream.setState({ reel: { kind, title:
          `${i + 1}/${moments.length} · ${fmtClock(m.tMs - startMs)} · ${momentText(m, sideName(m.team))}` } });
        seekToMs(m.tMs - REEL_LEAD_MS, "before");
        if (m.at) flyTo(m.at.x, m.at.y, m.at.r, 900);
        play(1);
      };
      next();
      timer = window.setInterval(() => {
        const m = moments[i];
        if (m && playheadMs() >= m.tMs + REEL_TAIL_MS) next();
      }, 200);
    }
    return () => {
      window.clearInterval(timer);
      useViewerStore.getState().setReplay((r) => ({ ...r, speed: before.speed, playing: false,
                                                    baseWallMs: 0, baseSnapMs: 0 }));
      if (kind === "timelapse") useStream.setState({ front: before.front });
    };
  }, [kind]);
}

// --- lower thirds --------------------------------------------------------------------

interface Toast { id: string; tag: string; text: string; at: string; team: 1 | 2 | null }
const TAG: Record<ReplayMarker["kind"], string> = {
  cap: "FLAGGE", radio: "FOB", vehicle: "FAHRZEUG", tickets: "TICKETS",
};
const TOAST_MS = 6000;
// A moment found after the playhead passed it still gets its line, this long.
// A ticket collapse is only known once it has run for a while.
const LATE_MS = 120_000;

/** The moments as they pass the playhead, as short lines for the audience. */
function useEventToasts(): Toast[] {
  const enabled = useStream((s) => s.toasts);
  const [list, setList] = useState<Toast[]>([]);
  useEffect(() => {
    if (!enabled) { setList([]); return; }
    let prevMs = 0, prevLen = 0, prevId: string | null = null;
    const shown = new Set<string>();
    const timers = new Set<number>();
    const timer = window.setInterval(() => {
      const r = useViewerStore.getState().replay;
      const now = playheadMs();
      const ms = r.markers;
      // After a seek, a new recording or at fast-forward there is nothing to
      // announce: a burst of old news, or lines nobody can read in time.
      const jumped = Math.abs(now - prevMs) > 10_000 * Math.max(1, r.speed);
      if (r.id !== prevId || !now || jumped || r.speed > 4 || useStream.getState().reel) {
        if (r.id !== prevId || jumped) shown.clear();
        prevId = r.id; prevMs = now; prevLen = ms.length;
        return;
      }
      const startMs = matchSpan().startMs;
      const fresh: Toast[] = [];
      ms.forEach((m, i) => {
        if (shown.has(m.key)) return;
        const crossed = m.tMs > prevMs && m.tMs <= now;
        const late = i >= prevLen && m.tMs <= prevMs && m.tMs > now - LATE_MS;
        if (!crossed && !late) return;
        shown.add(m.key);
        fresh.push({ id: m.key, tag: TAG[m.kind], team: m.team,
                     text: momentText(m, sideName(m.team)), at: fmtClock(m.tMs - startMs) });
      });
      prevMs = now; prevLen = ms.length;
      if (!fresh.length) return;
      setList((l) => [...l, ...fresh].slice(-3));
      const t = window.setTimeout(() => {
        timers.delete(t);
        setList((l) => l.filter((x) => !fresh.includes(x)));
      }, TOAST_MS);
      timers.add(t);
    }, 250);
    return () => {
      window.clearInterval(timer);
      timers.forEach((t) => window.clearTimeout(t));
    };
  }, [enabled]);
  return list;
}

function LowerThirds() {
  const toasts = useEventToasts();
  const title = useStream((s) => s.reel?.title ?? null);
  const msg = useStream((s) => s.note);
  useEffect(() => {
    if (!msg) return;
    const t = window.setTimeout(
      () => useStream.setState((s) => (s.note === msg ? { note: null } : {})), 3000);
    return () => window.clearTimeout(t);
  }, [msg]);
  if (!toasts.length && !title && !msg) return null;
  return (
    <div className="stream-lower" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="stream-toast" style={{ ["--tc" as string]: teamColor(t.team) }}>
          <span className="stream-tag">{t.tag}</span>
          <span>{t.text}</span>
          <span className="stream-at">{t.at}</span>
        </div>
      ))}
      {msg && <div key={msg.id} className="stream-toast stream-note">{msg.text}</div>}
      {title && <div className="stream-toast stream-title">{title}</div>}
    </div>
  );
}

// --- momentum ------------------------------------------------------------------------

function MomentumBar() {
  const frames = useViewerStore((s) => s.replay.frames);
  const frameCount = useViewerStore((s) => s.replay.frameCount);
  const cur = useViewerStore((s) => s.curSnap);
  const series = useMemo(() => sampleTickets(frames, frameCount), [frames, frameCount]);
  if (!cur || cur.gameState?.matchState !== "InProgress") return null;
  const held = (team: number) => (cur.captureZones ?? []).filter((z) => z.owningTeam === team).length;
  const m = momentum(series, Date.parse(cur.timestamp), { t1: held(1), t2: held(2) });
  if (!m) return null;
  const who = Math.abs(m.lead) < 0.12 ? "Ausgeglichen" : `Vorteil ${sideName(m.lead > 0 ? 1 : 2)}`;
  const end = m.endInMs != null && m.endInMs < 90 * 60_000
    ? ` · Ende in ~${Math.max(1, Math.round(m.endInMs / 60_000))} min` : "";
  return (
    <div className="stream-momentum" title="Momentum: Ticket-Tempo der letzten drei Minuten und Flaggenstand">
      <div className="stream-mbar">
        <i style={{ width: `${50 + 50 * m.lead}%`, background: "var(--team1)" }} />
        <i style={{ flex: 1, background: "var(--team2)" }} />
      </div>
      <span className="stream-mtxt">{who}{end}</span>
    </div>
  );
}

// --- the time-lapse's ticket graph -----------------------------------------------------

/** Both ticket lines, drawing themselves as the time-lapse runs. */
function TicketStrip() {
  const frames = useViewerStore((s) => s.replay.frames);
  const frameCount = useViewerStore((s) => s.replay.frameCount);
  const cur = useViewerStore((s) => s.curSnap);
  const speed = useViewerStore((s) => s.replay.speed);
  const series = useMemo(() => sampleTickets(frames, frameCount, 300), [frames, frameCount]);
  const { startMs, endMs } = matchSpan();
  const now = Date.parse(cur?.timestamp ?? "") || 0;
  const W = 620, H = 76;
  const [lo, hi] = ticketRange(series);
  const x = (t: number) => clamp((t - startMs) / Math.max(1, endMs - startMs), 0, 1) * W;
  const path = (team: 1 | 2) => series.filter((p) => p.tMs <= now)
    .map((p) => [p.tMs, team === 1 ? p.t1 : p.t2] as const)
    .filter((p): p is readonly [number, number] => p[1] != null)
    .map(([t, v], i) =>
      `${i ? "L" : "M"}${x(t).toFixed(1)},${(H - 4 - ((v - lo) / (hi - lo)) * (H - 8)).toFixed(1)}`)
    .join("");
  return (
    <div className="stream-strip">
      <div className="stream-strip-head">
        <b>Zeitraffer {speed}×</b>
        <span>{fmtClock(now - startMs)} / {fmtClock(endMs - startMs)}</span>
      </div>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`}>
        <line x1="0" x2={W} y1={H - 4} y2={H - 4} stroke="var(--border-strong)" />
        {([1, 2] as const).map((team) => (
          <path key={team} d={path(team)} fill="none" stroke={teamColor(team)} strokeWidth="3"
                strokeLinejoin="round" />
        ))}
      </svg>
    </div>
  );
}

// --- the end card ----------------------------------------------------------------------

function EndCardView() {
  const ref = useRef<HTMLCanvasElement>(null);
  const close = () => useStream.setState({ endCard: false });
  useEffect(() => {
    const v = useViewerStore.getState();
    const r = v.replay;
    const card = endCardData(r.frames, r.frameCount, v.replayKillTimeline);
    if (!card || !ref.current) { close(); return; }
    // The match's own length, where the server told us: a download restarted
    // part-way in holds less than the match.
    const { startMs, endMs } = matchSpan();
    if (r.totalMs > 0) card.durationMs = endMs - startMs;
    const gs = r.frames[0]?.gameState;
    const day = new Date(startMs).toLocaleDateString("de-DE",
      { day: "2-digit", month: "2-digit", year: "numeric" });
    drawEndCard(ref.current, card, [gs?.serverName, day].filter(Boolean).join(" · "));
  }, []);
  const savePng = () => ref.current?.toBlob((blob) => {
    if (!blob) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "match-abschluss.png";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 0);
  });
  return (
    <div className="stream-endcard" onClick={close}>
      <canvas ref={ref} onClick={(e) => e.stopPropagation()} />
      <div className="stream-endcard-btns" onClick={(e) => e.stopPropagation()}>
        <button onClick={savePng}>Als PNG speichern</button>
        <button onClick={close}>Schließen (Esc)</button>
      </div>
    </div>
  );
}

// --- the dock --------------------------------------------------------------------------

const TOGGLE_LABELS: [Toggle, string, string][] = [
  ["toasts", "Ereignisse", "Flagge gefallen, Fahrzeug zerstört … als Einblendung"],
  ["hotspots", "Hotspots", "pulsiert, wo in den letzten 45 Sekunden viel gestorben wird"],
  ["momentum", "Momentum", "wer gerade die Oberhand hat, mit Hochrechnung"],
  ["killLines", "Kill-Linien", "Strich vom Schützen zum Opfer, ab 300 m mit Entfernung"],
  ["front", "Frontlinie", "färbt die Karte nach Gebietskontrolle"],
];
const PEN_LABELS: [PenTool, string][] = [["free", "Stift"], ["arrow", "Pfeil"], ["circle", "Kreis"]];

const BroadcastIcon = () => (
  <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true" fill="none"
       stroke="currentColor" strokeWidth="2.2" strokeLinecap="round">
    <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
    <path d="M7.8 7.8a6 6 0 0 0 0 8.4M16.2 7.8a6 6 0 0 1 0 8.4" />
    <path d="M4.9 4.9a10 10 0 0 0 0 14.2M19.1 4.9a10 10 0 0 1 0 14.2" opacity=".6" />
  </svg>
);

// A click in the dock must not keep the keyboard: Space is play/pause, and on
// a focused checkbox or button it would flip that instead (or as well).
function releaseFocus(): void {
  const el = document.activeElement as HTMLElement | null;
  if (el && !el.classList.contains("stream-link")) el.blur();
}

function Dock() {
  const s = useStream();
  const replayId = useViewerStore((v) => v.replay.id);
  const loading = useViewerStore((v) => v.replay.loading);
  const hasFrames = useViewerStore((v) => v.replay.frameCount > 0);
  // Re-read the match span when the download moves; it is not a store field.
  useViewerStore((v) => v.replay.bufferedMs);
  const [link, setLink] = useState("");
  const live = isLiveId(replayId);
  const set = useStream.setState;

  if (!s.on) {
    return (
      <div className="stream-dock">
        <button className="stream-chip" onClick={() => setStreamOn(true)}
                title="Streamer-Werkzeuge einschalten: Einblendungen, Zeichenstift, Highlights, OBS-Links">
          <BroadcastIcon /> Stream
        </button>
      </div>
    );
  }

  const copy = async (text: string | null) => {
    if (!text) return;
    setLink(text);
    try {
      await navigator.clipboard.writeText(text);
      note("Link kopiert");
    } catch {
      note("Link steht im Feld unten");
    }
  };
  const { startMs, endMs } = matchSpan();
  const marks = hasFrames ? bookmarksIn(s.bookmarks, startMs, endMs) : [];
  const reel = (kind: "highlights" | "timelapse") =>
    set({ reel: s.reel?.kind === kind ? null : { kind, title: null } });
  // After the match: the whole recording has to be here first.
  const notYet = live ? "erst nach der Runde, im fertigen Replay"
               : loading ? "die Aufzeichnung lädt noch" : undefined;

  return (
    <div className="stream-dock" onClick={releaseFocus}>
      <div className="stream-bar">
        <button className="stream-chip on" onClick={() => setStreamOn(false)}
                title="Streamer-Werkzeuge ausschalten">
          <BroadcastIcon /> Stream
        </button>
        <button className="stream-fold" aria-expanded={!s.collapsed}
                title={s.collapsed ? "Werkzeuge zeigen" : "Werkzeuge einklappen"}
                onClick={() => set({ collapsed: !s.collapsed })}>
          {s.collapsed ? "Werkzeuge ▴" : "einklappen ▾"}
        </button>
      </div>
      {!s.collapsed && (
        <div className="stream-body">
          <h4>Einblendungen</h4>
          {TOGGLE_LABELS.map(([key, label, hint]) => (
            <label key={key} className="stream-row" title={hint}>
              <span>{label}</span>
              <input type="checkbox" checked={s[key]} onChange={() => set({ [key]: !s[key] })} />
            </label>
          ))}

          <h4>Zeichnen</h4>
          <div className="stream-btns">
            {PEN_LABELS.map(([tool, label]) => (
              <button key={tool} className={s.pen === tool ? "on" : ""}
                      onClick={() => set({ pen: s.pen === tool ? null : tool })}>{label}</button>
            ))}
          </div>
          <div className="stream-btns">
            {PEN_COLORS.map((c) => (
              <button key={c} className={"stream-swatch" + (s.penColor === c ? " on" : "")}
                      style={{ background: c }} aria-label={`Farbe ${c}`}
                      onClick={() => set({ penColor: c })} />
            ))}
            <span className="stream-gap" />
            <button disabled={!s.shapes.length} title="Letzten Strich entfernen (Strg+Z)"
                    onClick={() => set({ shapes: s.shapes.slice(0, -1) })}>↶</button>
            <button disabled={!s.shapes.length} onClick={() => set({ shapes: [] })}>Leeren</button>
          </div>

          <h4>Lesezeichen</h4>
          <div className="stream-btns">
            <button disabled={!hasFrames} onClick={addBookmark}
                    title="Diesen Moment merken, mit Kameraposition">Setzen (B)</button>
          </div>
          {marks.map((b) => (
            <div key={b.tMs} className="stream-mark">
              <button onClick={() => { seekToMs(b.tMs - 5000, "before"); applyView(b); }}
                      title="Fünf Sekunden davor einsteigen">▶ {fmtClock(b.tMs - startMs)}</button>
              <button aria-label="Lesezeichen löschen"
                      onClick={() => set({ bookmarks: s.bookmarks.filter((x) => x !== b) })}>×</button>
            </div>
          ))}

          <h4>Nach dem Spiel</h4>
          <div className="stream-btns">
            <button disabled={!!notYet} title={notYet ?? "Die größten Momente, je 15 Sekunden"}
                    className={s.reel?.kind === "highlights" ? "on" : ""}
                    onClick={() => reel("highlights")}>
              {s.reel?.kind === "highlights" ? "Stopp" : "Highlights"}</button>
            <button disabled={!!notYet} title={notYet ?? "Die ganze Runde in gut einer Minute"}
                    className={s.reel?.kind === "timelapse" ? "on" : ""}
                    onClick={() => reel("timelapse")}>
              {s.reel?.kind === "timelapse" ? "Stopp" : "Zeitraffer"}</button>
            <button disabled={!hasFrames} title="Sieger, Ticket-Verlauf und MVPs als 16:9-Bild"
                    onClick={() => set({ endCard: true })}>Abschlusskarte</button>
          </div>

          <h4>Teilen &amp; OBS</h4>
          <div className="stream-btns">
            <button disabled={live || !hasFrames} onClick={() => { void copy(momentUrl()); }}
                    title={live ? "erst nach der Runde, im fertigen Replay"
                                : "Replay, Zeitpunkt und Kamera als Link für den Chat"}>
              Link auf diesen Moment</button>
            <button onClick={() => set({ clean: true })}
                    title="Blendet alle Bedienelemente aus, 16:9. Zurück mit Esc.">Clean Feed</button>
          </div>
          <div className="stream-btns" title="Adressen für eine OBS-Browserquelle">
            <span className="stream-lbl">OBS:</span>
            <button onClick={() => { void copy(obsUrl("clean")); }}>Feed</button>
            <button onClick={() => { void copy(obsUrl("killfeed")); }}>Kill-Feed</button>
            <button onClick={() => { void copy(obsUrl("tickets")); }}>Tickets</button>
          </div>
          {link && <input className="stream-link" readOnly value={link}
                          onFocus={(e) => e.target.select()} aria-label="Zuletzt erzeugter Link" />}
        </div>
      )}
    </div>
  );
}

// --- the layer ---------------------------------------------------------------------------

export function StreamLayer() {
  const on = useStream((s) => s.on);
  const clean = useStream((s) => s.clean);
  const showMomentum = useStream((s) => s.momentum);
  const lapse = useStream((s) => s.reel?.kind === "timelapse");
  const endCard = useStream((s) => s.endCard);
  useBoot();
  return (
    <>
      <Dock />
      {on && <StreamOn />}
      {on && showMomentum && <MomentumBar />}
      {on && lapse && <TicketStrip />}
      {on && endCard && <EndCardView />}
      {on && clean && (
        <button className="stream-clean-exit" onClick={() => useStream.setState({ clean: false })}>
          Clean Feed beenden (Esc)
        </button>
      )}
    </>
  );
}

/** Everything that listens or runs only while the tools are on. */
function StreamOn() {
  useKeys();
  usePen();
  useReel();
  // Another recording (or the next live round) is another map: what was drawn
  // on the last one, and whatever was running over it, does not carry over.
  const id = useViewerStore((s) => s.replay.id);
  useEffect(() => { useStream.setState({ shapes: [], reel: null, endCard: false }); }, [id]);
  return <LowerThirds />;
}
