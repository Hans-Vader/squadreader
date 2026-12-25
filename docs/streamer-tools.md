# Streamer tools

Tools for showing the map on a stream: during the round, in the
[live map](live-map.md), and after it, in the replay. They are all behind one
button. Until **Stream** (bottom left of the player) is pressed, the player
looks and behaves as it always did. The button is remembered per browser.

The user interface of these tools is German, like the rest of this fork's own
additions.

> The live map shows both teams a few seconds behind the game. Put it on a
> public stream and every player on the server can watch it. Use a stream
> delay, or keep the live map for matches where both sides know.

## What the button turns on

| Tool | What it does |
| --- | --- |
| Ereignisse | A line at the bottom when a flag changes hands, a vehicle is destroyed, a FOB radio is dug down or a side loses 25 tickets in a minute. Not shown above 4x speed or right after a seek. |
| Hotspots | A pulsing ring where three or more players went down within 120 m in the last 45 seconds. |
| Momentum | A bar under the match strip: who is losing tickets slower over the last three minutes, leaning a little towards whoever holds more flags, and when the first side runs out at that rate. |
| Kill-Linien | A line from shooter to victim for five seconds, with the distance from 300 m. |
| Frontlinie | Tints the map by who holds the ground: players, held flags and FOB radios. Off by default. |
| Zeichnen | Pen, arrow and circle in four colours. A left drag draws instead of panning; the wheel still zooms. `Ctrl+Z` removes the last stroke, `Esc` puts the pen away. Drawings are gone when another recording opens. |
| Lesezeichen | `B` marks the current moment and camera. Marks are kept in the browser by time of day, so one set during a live round shows up in the finished recording of that round. |
| Highlights | Plays the eight biggest moments, fifteen seconds each, flying the camera to each one. |
| Zeitraffer | The whole round in about 75 seconds, with the front line on and both ticket lines drawing themselves at the bottom. |
| Abschlusskarte | Winner, tickets, ticket lines and the round's best players as a 1920 x 1080 picture, with a button to save it as PNG. During a live round it shows the standing. |
| Link auf diesen Moment | Copies a link to this replay at this second with this camera. |
| Clean Feed | Hides every control and letterboxes the player to 16:9, with the scores a size larger. `Esc` leaves it. |

Highlights, Zeitraffer and the moment link need the finished recording; in the
live map they are greyed out.

Hotspots, kill lines, the front line and drawings are painted into the map's
own canvas, so a clip saved with the **Clip** button contains them. The lines
of text (events, highlight titles) are not part of a clip.

## OBS

Three buttons under **OBS** copy an address for a browser source:

- **Feed**: the clean feed (`?stream=clean`). Set the source to 1920 x 1080.
- **Kill-Feed**: only the kill feed, on a transparent page (`?overlay=killfeed`).
- **Tickets**: only the match strip, on a transparent page (`?overlay=tickets`).

Copied from the live map they point at the live map, copied from a replay at
that replay, which then starts playing by itself. A live address needs the
moderator login like every other view of the live map: open the source's
*Interact* window once and sign in. The session is a cookie, so it lasts until
it expires or the server ends it.

## Links to a moment

`?mode=replay&id=<recording>&t=<seconds>&cam=<zoom>,<x>,<y>` opens a replay at
`t` seconds into the match. `cam` is optional. This is the one part that works
without the Stream button: whoever follows such a link lands on the moment.
