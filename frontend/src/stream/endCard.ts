// The end card, painted on a 1920 x 1080 canvas. Fork-only. A canvas and not
// markup, because the card has two jobs: to be shown at the end of a stream,
// and to be saved as a picture for Discord. One painting does both, with no
// DOM-to-image library.

import { teamColor } from "../canvas/draw";
import { ticketRange, type EndCard } from "./logic";
import { fmtClock } from "./streamStore";

const W = 1920, H = 1080;
const FONT = "Inter, system-ui, 'Segoe UI', Roboto, sans-serif";
const INK = "#e7e9ee", MUTE = "#8b93a1", GOLD = "#ffd43b";

type Ctx = CanvasRenderingContext2D;

function text(g: Ctx, s: string, x: number, y: number, font: string, color: string,
              align: CanvasTextAlign = "center", maxW = 0): void {
  g.font = `${font} ${FONT}`;
  g.fillStyle = color;
  g.textAlign = align;
  // A name longer than its tile is cut, not squeezed: squeezed text is unreadable.
  if (maxW && g.measureText(s).width > maxW) {
    while (s.length > 1 && g.measureText(s + "…").width > maxW) s = s.slice(0, -1);
    s += "…";
  }
  g.fillText(s, x, y);
}

function panel(g: Ctx, x: number, y: number, w: number, h: number, fill: string): void {
  g.beginPath();
  g.roundRect(x, y, w, h, 14);
  g.fillStyle = fill;
  g.fill();
}

export function drawEndCard(cv: HTMLCanvasElement, c: EndCard, footer: string): void {
  cv.width = W;
  cv.height = H;
  const g = cv.getContext("2d");
  if (!g) return;
  const bg = g.createLinearGradient(0, 0, W, H);
  bg.addColorStop(0, "#0a0c11");
  bg.addColorStop(1, "#171b26");
  g.fillStyle = bg;
  g.fillRect(0, 0, W, H);
  g.textBaseline = "alphabetic";

  text(g, c.final ? "MATCH BEENDET" : "ZWISCHENSTAND", W / 2, 84, "700 30px", MUTE);
  text(g, c.map || "—", W / 2, 150, "800 60px", INK, "center", 1500);
  text(g, `Spielzeit ${fmtClock(c.durationMs)}`, W / 2, 200, "500 30px", MUTE);

  // The two sides, the winner's with its tag.
  c.teams.forEach((t, i) => {
    const cx = i === 0 ? W * 0.27 : W * 0.73;
    const col = teamColor(t.id);
    if (c.winner === t.id) {
      panel(g, cx - 95, 232, 190, 50, GOLD);
      text(g, c.final ? "SIEG" : "FÜHRT", cx, 269, "900 32px", "#14161c");
    }
    text(g, t.name, cx, 372, "800 76px", col, "center", 620);
    text(g, t.tickets == null ? "—" : String(t.tickets), cx, 540, "900 170px", INK);
    text(g, "TICKETS", cx, 584, "700 24px", MUTE);
    text(g, `${t.kills} Kills · ${t.deaths} Tode`, cx, 632, "500 32px", MUTE);
  });
  text(g, ":", W / 2, 520, "900 150px", "#3a4252");

  // Both ticket lines over the match.
  const gx = 160, gy = 670, gw = W - 320, gh = 150;
  panel(g, gx - 24, gy - 16, gw + 48, gh + 32, "rgba(255,255,255,0.035)");
  const pts = c.series;
  if (pts.length > 1) {
    const t0 = pts[0]!.tMs, span = Math.max(1, pts[pts.length - 1]!.tMs - t0);
    const [lo, hi] = ticketRange(pts);
    g.lineWidth = 5;
    g.lineJoin = "round";
    for (const team of [1, 2] as const) {
      g.beginPath();
      let pen = false;
      for (const p of pts) {
        const v = team === 1 ? p.t1 : p.t2;
        if (v == null) continue;
        const x = gx + ((p.tMs - t0) / span) * gw, y = gy + gh - ((v - lo) / (hi - lo)) * gh;
        if (pen) g.lineTo(x, y); else { g.moveTo(x, y); pen = true; }
      }
      g.strokeStyle = teamColor(team);
      g.stroke();
    }
  }

  // The match's best, as many as scored at all.
  const n = c.mvps.length;
  if (n) {
    const gap = 20, x0 = 80, tw = (W - 2 * x0 - (n - 1) * gap) / n;
    c.mvps.forEach((m, i) => {
      const x = x0 + i * (tw + gap), mid = x + tw / 2;
      panel(g, x, 868, tw, 150, "rgba(255,255,255,0.055)");
      text(g, m.label.toUpperCase(), mid, 906, "700 20px", MUTE, "center", tw - 24);
      text(g, m.name, mid, 954, "700 34px", teamColor(m.team), "center", tw - 28);
      text(g, m.value, mid, 1000, "800 36px", INK, "center", tw - 28);
    });
  }
  text(g, footer, W / 2, 1056, "500 22px", "#5b626e", "center", W - 200);
}
