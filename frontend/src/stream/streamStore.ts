// What the streamer tools are doing right now. Fork-only. Everything hangs off
// `on`: until the Stream button is pressed, nothing here draws, listens or
// shows. The one exception is opening a link to a moment, which a viewer
// follows without ever pressing anything.

import { create } from "zustand";
import { useViewerStore } from "../state/viewerStore";
import { replayClock } from "../state/replayClock";
import { isLiveId, LIVE_DELAY_MS } from "../api/recordings";
import { frameIndexAtMs, type Bookmark, type MomentView } from "./logic";

export type PenTool = "free" | "arrow" | "circle";
/** A drawing on the map, in world cm, so it stays put when the camera moves. */
export interface Shape { tool: PenTool; color: string; pts: { x: number; y: number }[] }
export type Overlay = "killfeed" | "tickets";
export const TOGGLES = ["toasts", "hotspots", "momentum", "killLines", "front"] as const;
export type Toggle = (typeof TOGGLES)[number];
export const PEN_COLORS = ["#ffd43b", "#ff5b52", "#5aa0e0", "#ffffff"];

export interface Reel {
  kind: "highlights" | "timelapse";
  /** The lower third while it runs. */
  title: string | null;
}

interface StreamState extends Record<Toggle, boolean> {
  on: boolean;
  collapsed: boolean;
  /** Clean feed: the map and the scores, none of the controls. */
  clean: boolean;
  /** A single element on a transparent page, for an OBS browser source. URL only. */
  overlay: Overlay | null;
  pen: PenTool | null;
  penColor: string;
  shapes: Shape[];
  bookmarks: Bookmark[];
  reel: Reel | null;
  endCard: boolean;
  /** Short confirmations ("Lesezeichen gesetzt"), shown where the event toasts are. */
  note: { id: number; text: string } | null;
}

const LS_KEY = "sqr.stream";
const BM_KEY = "sqr.stream.bookmarks";
const BM_MAX = 200;

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch { return fallback; }
}
function save(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* blocked or full */ }
}

const query = typeof window === "undefined"
  ? new URLSearchParams() : new URLSearchParams(window.location.search);
const urlOverlay = query.get("overlay");
const urlClean = query.get("stream") === "clean";
const saved = load<Partial<StreamState>>(LS_KEY, {});
const bool = (v: unknown, d: boolean) => (typeof v === "boolean" ? v : d);
const savedBookmarks = load<Bookmark[]>(BM_KEY, []);

export const useStream = create<StreamState>(() => ({
  // A clean-feed link is the button already pressed: OBS cannot press it.
  on: urlClean || bool(saved.on, false),
  collapsed: bool(saved.collapsed, false),
  clean: urlClean,
  overlay: urlOverlay === "killfeed" || urlOverlay === "tickets" ? urlOverlay : null,
  toasts: bool(saved.toasts, true),
  hotspots: bool(saved.hotspots, true),
  momentum: bool(saved.momentum, true),
  killLines: bool(saved.killLines, true),
  front: bool(saved.front, false),
  pen: null,
  penColor: PEN_COLORS[0]!,
  shapes: [],
  bookmarks: Array.isArray(savedBookmarks) ? savedBookmarks : [],
  reel: null,
  endCard: false,
  note: null,
}));

// What survives a reload: the switch and the choices, not what is on screen.
useStream.subscribe((s, prev) => {
  if (TOGGLES.some((k) => s[k] !== prev[k]) || s.on !== prev.on || s.collapsed !== prev.collapsed) {
    save(LS_KEY, { on: s.on, collapsed: s.collapsed,
                   ...Object.fromEntries(TOGGLES.map((k) => [k, s[k]])) });
  }
  if (s.bookmarks !== prev.bookmarks) save(BM_KEY, s.bookmarks.slice(-BM_MAX));
});

let noteId = 0;
export function note(text: string): void {
  useStream.setState({ note: { id: ++noteId, text } });
}

/** Off means off: the tools, the pen and whatever was running. */
export function setStreamOn(on: boolean): void {
  useStream.setState(on ? { on } : { on, clean: false, pen: null, reel: null, endCard: false });
}

// --- the player, from outside its components -----------------------------------

const snapMs = (s: { timestamp?: string | null } | undefined) => Date.parse(s?.timestamp ?? "") || 0;

/** The playhead on the match clock (epoch ms); 0 while nothing is loaded. */
export function playheadMs(): number {
  const r = useViewerStore.getState().replay;
  if (!r.frameCount) return 0;
  return replayClock.valid ? replayClock.ms : snapMs(r.frames[r.currentIdx]);
}

/** Where the match begins and ends on that clock, as far as it is known. */
export function matchSpan(): { startMs: number; endMs: number } {
  const r = useViewerStore.getState().replay;
  const startMs = r.matchStartMs || r.startMs || snapMs(r.frames[0]);
  return { startMs, endMs: r.totalMs > 0 ? startMs + r.totalMs : r.bufferedMs };
}

/**
 * Seek to a point on the match clock. The same rules as the timeline's own
 * seek (TimelineBar.seekToMs), which is a closure inside that component: a
 * point that is held is a search, one that is not restarts the download
 * there, and a live round never goes past its live edge.
 */
export function seekToMs(target: number, prefer: "after" | "before" = "after"): void {
  const s = useViewerStore.getState();
  const r = s.replay;
  if (!r.frameCount) return;
  const windowStart = r.startMs || snapMs(r.frames[0]);
  if (isLiveId(r.id)) {
    target = r.loading ? Math.min(target, r.bufferedMs - LIVE_DELAY_MS)
                       : Math.min(Math.max(target, windowStart), r.bufferedMs);
  }
  if (!(target >= windowStart - 1000 && target <= r.bufferedMs)) {
    s.restartReplayAt(Math.max(r.matchStartMs || windowStart, target));
    return;
  }
  const idx = frameIndexAtMs(r.frames, r.frameCount, target, prefer);
  s.setReplay((x) => ({ ...x, currentIdx: idx, baseWallMs: 0, baseSnapMs: 0 }));
}

/** Put the camera where a link or a bookmark had it. */
export function applyView(v: MomentView): void {
  const s = useViewerStore.getState();
  s.setFollowKey(null);
  s.setFollowVehicleId(null);
  s.setView((cur) => ({ ...cur, zoom: v.zoom, panX: v.panX, panY: v.panY, userInteracted: true }));
}

export function addBookmark(): void {
  const tMs = playheadMs();
  if (!tMs) return;
  const { zoom, panX, panY } = useViewerStore.getState().view;
  useStream.setState((s) => ({ bookmarks: [...s.bookmarks, { tMs, zoom, panX, panY }] }));
  note(`Lesezeichen bei ${fmtClock(tMs - matchSpan().startMs)} gesetzt`);
}

export function fmtClock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
