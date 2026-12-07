# Tidepool Demo Animation (Scene Player)

Deterministic `1920×1080` Canvas 2D scene player for the Tidepool v0.2 demo video. Runs with zero external dependencies and zero network requests at runtime.

## Running locally

Open [index.html](index.html) directly in Chrome (`file://...`) or serve the directory locally:

```sh
python3 -m http.server 8088 --directory media/demo-animation
```

Then visit `http://127.0.0.1:8088/`.

## Keyboard controls

| Key     | Action                                                                 |
| ------- | ---------------------------------------------------------------------- |
| `→`     | Next stage (`1 → 2 → 3 → 4 → 5 → 1`)                                   |
| `Space` | Next stage on stages `1–4`; adds `+0.10 USDC` payment on stage `5`     |
| `←`     | Previous stage                                                         |
| `R`     | Restart current stage (resets stage `5` vault to `0.00 / 1.00`)        |
| `H`     | Toggle HUD overlay (off by default for clean recording)                |
| `L`     | Toggle loop mode (loops stage sequence vs. holding on the final frame) |

## URL parameters

| Parameter | Values          | Effect                                                                                      |
| --------- | --------------- | ------------------------------------------------------------------------------------------- |
| `stage`   | `1` – `5`       | Start directly on the given stage (default `1`)                                             |
| `seed`    | string / number | Deterministic PRNG seed (default `402`)                                                     |
| `labels`  | `1` / `0`       | Show role callouts (`buyers`, `merchants`, `LP pools`, `Reactive`) in Stage 4 (default `0`) |
| `bg`      | `green`         | Use `#00FF00` chroma-key background on Stage 5 instead of transparent alpha                 |
| `steps`   | `0` – `10`      | Pre-fill Stage 5 vault in `0.10 USDC` increments (default `0`)                              |
| `loop`    | `1` / `0`       | Enable or disable stage looping (default `1`)                                               |
| `hud`     | `1` / `0`       | Start with the HUD visible or hidden (default `0`)                                          |
| `t`       | seconds         | Freeze at a fixed deterministic timestamp (useful for inspection)                           |

## Stages

1. **Problem** (`23s`) — One merchant on Base & Unichain, buyers dripping `0.10` USDC on Base while `bills` sit in Unichain (`paid here · spends there`).
2. **Two roles + first sweep** (`26s`) — LP pools and Reactive Network lighthouse fade in; Base vault reaches `1.00` and executes `prepare → commit → debit → payout → finalize` (`1.00` sinks into Base pool, `0.997` rises from Unichain pool, `0.003` fee splits `0.002` LP + `0.001` protocol; `nothing is bridged`).
3. **Scale** (`26s`) — Three merchants in distinct home lanes, Base + Unichain bright lanes plus three dashed `roadmap` lanes, 30 buyers, and overlapping sweeps.
4. **Swarm** (`24s`) — Force-graph style network where nodes act as both buyers and merchants with hundreds of micro-dots and periodic Reactive sweep pulses (`?labels=0` cold open, `?labels=1` finale).
5. **Gauge overlay** — Compact transparent panel (`?bg=green` for chroma key) filling `0.00 → 1.00` in ten `0.10` steps via `Space`.

## Recording guide

1. **Browser setup:** Open `index.html` in a clean Chrome window sized to `1920×1080` (or fullscreen on a 16:9 display at 100% zoom, bookmarks bar hidden).
2. **HUD off:** Keep the HUD hidden (the default). Press `H` only to check stage timing, then press `H` again before recording.
3. **Cursor hidden:** Move the mouse off the viewport or leave it untouched for `1.5s` — the player hides the cursor automatically.
4. **Screen Studio / QuickTime:**
   - Capture the Chrome window at **1080p 60 fps**.
   - Disable auto-zoom on Screen Studio during animation takes so the `1920×1080` canvas stays locked at 1:1.
   - Let each stage (`1–4`) loop twice (`L` on), and capture Stage 4 twice: once with `?stage=4` (cold open) and once with `?stage=4&labels=1` (finale).
   - For Stage 5 (gauge overlay), record `?stage=5&bg=green` (for chroma key in CapCut/Screen Studio) or capture alpha directly via browser source, tapping `Space` in sync with each buyer payment.
