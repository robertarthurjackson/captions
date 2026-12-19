# Live captions

A phone PWA that shows what the coach says live, in big white-on-black text, with the current
drill in a yellow banner. Built for a player who is deaf: her phone sits on her wheelchair and
shows the captions.

## Use it (3 steps)

1. **Coach:** open the site and tap **Speak (coach)**. You get a 4-letter code and a QR code.
   Tap **Start listening** and allow the microphone.
2. **Her phone:** open the site, tap **Watch (her phone)** and type the code. You can also scan
   the QR code or open `https://<host>/w/CODE`. Add it to the home screen so it opens full screen.
   The screen stays on.
3. Talk. Her screen shows the words as you speak. If you say a drill name ("passing", "water
   break"…), it becomes the big banner and stays until the next drill. You can also tap a drill
   button, or type a message.

**Solo** mode uses one phone for everything: it listens and shows the captions itself.

## Features

- Web Speech API in continuous mode with interim results. It uses `en-CA` and falls back to `en-US`
  if that isn't supported. Recognition restarts by itself when the browser ends it, with backoff
  if it keeps failing.
- Relay: the coach sends with `POST /api/room/CODE/pub`. Her phone receives over SSE. If no
  snapshot arrives within 5 s, it falls back to long-polling and remembers that, because some
  proxies buffer event streams (Cloudflare *quick* tunnels do). It reconnects on its own: there's a
  heartbeat watchdog, and it also reconnects when the screen comes back on or the network returns.
- Each reconnect sends the full state (last lines, drill), so nothing goes stale. The coach's code
  is kept in localStorage. If the server restarts, the coach's phone reclaims the same code, so her
  phone never needs a new code.
- The display shows the newest line largest, the lines before it smaller, and scrolls on its own.
  The A−/A+ font size is remembered. Wake Lock is taken again after `visibilitychange`.
- Drills: an editable list on the coach phone (localStorage). Add extra trigger words after a slash,
  e.g. `water break / water / drink`. The drill names go to her phone with the room. A change
  flashes the banner (visual only, no sound).
- PWA: manifest, icons, and a network-first service worker that never caches `/api`.
- Dependencies: Python stdlib only for the app (lip reading has its own venv, see below). The QR encoder (Kazuhiko Arase, MIT) is vendored in
  `site/vendor/qr.js` and built by `tools_bundle_qr.js`. No CDN.

Mic note: browsers only allow the microphone over **HTTPS** (or localhost). Speak and Solo need
it. Watch doesn't. Use Chrome on Android or Safari on iPhone (iOS 14.5+).

## Run / deploy

- Manual run: `python3 server.py 8099` (rooms live in memory and expire after 12 h idle).
- Install the service once (as with rolodex): `ssh umbrel@umbrel.local`, then
  `sudo sh /home/household/projects/captions/deploy/install.sh`.
  Logs go to `/home/household/logs/captions.log` and `captions.err.log`.

## Public HTTPS hostname (needs the owner, once)

The household tunnel is managed from the Cloudflare dashboard (cloudflared runs with
`--token-file /etc/cloudflared/token`), so nothing here can add a hostname. `app.robroth.ca` sits
behind Cloudflare Access. Her phone must not have to sign in, so captions gets its **own**
hostname:

1. dash.cloudflare.com → **Zero Trust** → **Networks** → **Tunnels**. Open the tunnel that already
   lists `app.robroth.ca` under **Public hostnames** (… → Configure).
2. **Public Hostname** tab → **Add a public hostname**: Subdomain `captions`, Domain `robroth.ca`,
   Path empty, Service type `HTTP`, URL `localhost:8099`. (If app.robroth.ca's service uses an IP
   such as `192.168.1.51:…` rather than `localhost`, use `192.168.1.51:8099`.) Save. The DNS
   record is created automatically.
3. Zero Trust → **Access** → **Applications**: make sure no application covers
   `captions.robroth.ca`. Watch for a wildcard like `*.robroth.ca`. If one does, add a separate
   application for `captions.robroth.ca` with a **Bypass** policy (Include: Everyone). Don't change
   the app.robroth.ca application.
4. Check: open https://captions.robroth.ca on a phone that isn't signed in. It should show the
   three buttons with no Cloudflare sign-in page.

The site is public, but it holds only live captions. Publishing to a room needs that room's
secret token, which only the coach's phone has. Rooms are capped at 300.

## Tests

- `python3 tests/test_relay.py [base]`: room create, SSE delivery, reconnect catch-up, bad
  token, reclaim after restart, clear.
- `python3 tests/test_relay.py --poll [base]`: long-poll path.
- `node tests/test_matcher.js`: drill detection.
- `NODE_PATH=<jsdom>/node_modules node tests/dom_test.js [base]`: the whole UI in jsdom with a
  fake SpeechRecognition (coach → her phone, drills, auto-restart, typed text, font size, Solo).

## Lip reading (v2, coach phone camera)

On the coach's Speak screen, open **👄 Lip reading**. Hold the phone at arm's length, facing you,
with your face lit.

- **Hold & say a drill:** press and hold, say the drill name, then release. The server reads your
  lips and picks the drill from your drill list. This is the reliable part, and it works when the gym
  is too loud for the mic.
- **Continuous lips:** sends back-to-back 4 s clips. It changes the drill only when a drill name is
  clearly seen. Whole sentences go to her screen only if you tick the box (marked 👄), because they
  are often wrong.

Measured on this server (CPU only, 3 threads; details in `lipread/README.md`):

- Free sentences: **40.5% word error** on 40 LRS3 (TED) test clips, and **40.7%** on 52 raw
  GRID videos through our full pipeline.
- Drill-style closed vocabulary: **50/52 (96%)** for colour words and **45/52 (87%)** for command
  words, on the same GRID videos.
- Speed: about **1.1–2 s for a 3 s clip**. The worker uses about 0.6–1.1 GB RAM and stops after
  10 idle minutes.
- All of this is on frontal, well-lit studio video. A moving coach, side angles, a mask, a beard
  or poor gym light will do worse. Not yet tried in a real gym.
- Setup: `lipread/setup.sh` (venv + models, ~210 MB, gitignored). The server says
  "not installed" if the setup is missing.
- Licence: Auto-AVSR code is Apache-2.0. The model weights (trained on LRS3/TED) are for
  **research and non-commercial use only**. That fits volunteer coaching, but don't sell this.

## Later (not built)

- A lapel or Bluetooth mic on the coach is still the biggest win for loud gyms, because speech
  recognition beats lip reading by a wide margin.
- Audio-visual fusion (mic + lips in one model) would help in noise, but needs the AV model (~1 GB).
- Server-side speech-to-text (e.g. Whisper) for phones whose browser lacks Web Speech.
