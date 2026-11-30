# Desktop performance baseline

**Decision (2026-11-29): Scout stays on Tauri.** Moving to native Rust (Dioxus + Blitz) was tested in phase 2 below
and didn't work: Blitz's GPU renderer used more memory than WebView2 on this PC, and its CPU renderer, though about
10x lighter, has layout and redraw bugs. Tauri itself measured fast, so improvements continue inside it.

All code from this work was reverted the same day: the Games/Music lazy-loading change from phase 1 and the
`blitz-test/` crate from phase 2 are gone. This file is kept as the record of what was measured and why.

Measured 2026-11-29 on the installed release build (`%LOCALAPPDATA%\Programs\Scout\Scout.exe`, built 09:47 that day),
Windows 11, opening on the Agent home. This is phase 0 of the plan: slim down inside Tauri first, then test the chat
view in Blitz. Later phases are judged against these numbers.

## Startup (3 cold starts)

| Step | Time after launch |
|---|---|
| Window exists | 1.0 s (first run 2.1 s) |
| Page starts loading | 0.45 s |
| Page parsed (DOMContentLoaded) | ~0.53 s |
| First content painted | ~0.8 s |

The page itself is quick: first content shows 360 ms after it starts loading. Most of the second before the window is
WebView2 starting up.

## Memory (idle, 20 s after start)

Private memory, which is what counts. Working sets add up to ~540 MB, but that double-counts shared pages.

| Process | Private MB |
|---|---|
| WebView2 renderer (the page) | 114 |
| WebView2 GPU process | 77 |
| WebView2 browser process | 36 |
| Scout.exe (Rust side) | 30 |
| WebView2 network service | 13 |
| WebView2 storage service | 9 |
| WebView2 crash handler | 3 |
| **Total (7 processes)** | **~280** |

JS heap: 13 MB. DOM: ~1,500 nodes. Rust is about 10%; WebView2 is about 90%.

## Bundle loaded at startup: 1.9 MB

| File | KB | Note |
|---|---|---|
| `index-*.js` | 594 | main app |
| `Dock-*.js` | 463 | loaded at startup although the dock is closed (likely xterm, CodeMirror, noVNC) |
| `dist-*.js` | 308 | a shared library chunk |
| `index-*.css` | 178 | |
| `preload-helper-*.js` | 129 | |
| `Settings-*.js` | 65 | loaded although Settings is closed |
| `Games-*.js` | 59 | loaded although no game is open |
| `Music-*.js` | 16 | loaded although Music is closed |

## Chat scrolling (`.agent-scroll` on the Agent home)

| Messages | Avg frame | 95th pct | Frames over 25 ms |
|---|---|---|---|
| 91 (as opened) | 17.5 ms | 17.6 ms | 3 (one 192 ms spike on the first scroll) |
| ~590 (copies added) | 16.7 ms | 18.5 ms | 1 |

Even ~590 messages scroll at 60 fps, so the browser rendering long chats is not a bottleneck today.

## Not measured yet

- **Streaming:** React re-renders and markdown parsing while a reply streams in. This needs a real reply, which costs
  usage. It is the most likely remaining source of lag.
- **The Code tab's transcript** (`Transcript.tsx`), and memory with the dock's terminal or editor open.

## What it means for phase 1

1. The best memory win is WebView2 itself (the renderer and GPU process, ~190 MB together), not React. Phase 1 can trim
   it a bit (lazy loading, WebView2 flags). Getting it much lower needs Blitz (phase 2).
2. Lazy-load `Dock`, `Settings`, `Games` and `Music`. That's ~600 KB of JS the first screen doesn't need.
3. Virtualizing the chat is not urgent for scrolling. Look at streaming cost first.

## Phase 1 results (2026-11-29)

Most of phase 1 was already in place:
- **Markdown:** `Markdown` in `Transcript.tsx` splits a reply into blocks, memoizes each one and defers drawing with
  `useDeferredValue`, so streaming only re-parses the last block. Swapping react-markdown would mean rewriting the file
  links and code blocks for little gain, so it stays.
- **WebView2:** `idle_memory.rs` already lowers WebView2's memory target while the window is minimized, and Tauri is
  built with no extra features.
- **Dock and Settings** are preloaded on purpose, once the window is idle (2.5 s in), so they open instantly. That
  stays: it doesn't delay the first paint.

Changed: Games and Music no longer come along with that preload. `Settings` and `Onboarding` import `closeGame` and
`closeMusic` only when a setting turns them off, and the Dock's Games tab is lazy.

| | Before | After |
|---|---|---|
| JS/CSS loaded by 12 s | 1,879 KB | 1,795 KB (no Games, Music or game chunks) |
| JS heap | 13 MB | 10 MB |
| First content | 360 ms after the page starts | 372 ms (same) |
| Private memory, 3 runs | 276–283 MB | 275–305 MB (same, within noise; the GPU process varies) |
| Chat scroll, ~550 messages | 16.7 ms average frame | 16.9 ms (same) |

Conclusion: the web side is already lean. What's left is WebView2's own ~250 MB, which can only be cut by a different
engine. That's phase 2, the Blitz test of the chat view.

## Phase 2: Blitz test of the chat view (2026-11-29)

`blitz-test/` is the Agent chat view (`AgentChat`, `MessageView`, the composer) in Dioxus 0.7.10 on Blitz: same markup
and class names, styled by `ui/src/styles.css` and `ui/src/agent/agent.css` unchanged, markdown from `pulldown-cmark`
drawn as real elements and cached per block. Env vars: `SPIKE_MSGS` (default 100), `SPIKE_STREAM=1` (streams a long
reply), `SPIKE_CSS` (extra CSS to try workarounds). Build features: `cpu` (CPU renderer), `incremental` (Blitz's
incremental layout). Building needs `PYTHON3` set to a Python 3 (Stylo's build script) and about 4 GB of disk.

This PC is a Snapdragon (ARM64, Adreno X1-45), where the GPU shares system RAM.

### Memory and startup

| | Private memory | Processes | Window shown |
|---|---|---|---|
| Scout today (WebView2) | ~280 MB | 7 | ~1.0 s |
| Blitz, GPU renderer (Vello on wgpu) | 340–400 MB | 1 | 0.4 s |
| **Blitz, CPU renderer (vello_cpu)**, 100 messages | **23–28 MB** | 1 | 0.4 s |
| **Blitz, CPU renderer**, 550 messages | **53–73 MB** | 1 | 0.25 s |

The GPU renderer reserves large GPU buffers and runs Qualcomm's shader compiler, and on this chip that memory counts as
the app's own. The CPU renderer uses about a tenth of WebView2's memory. Dioxus 0.7.10 only uses the CPU renderer on
the iOS simulator, so `blitz-test/vendor/dioxus-native` is a copy whose one change is a `cpu` feature that switches it.

### Speed (CPU renderer; paint time per frame from vello_cpu's own log)

| Test | Default layout | Incremental layout |
|---|---|---|
| Scroll, 100 messages | 67 frames, 5 ms paint | every wheel step drawn, 5 ms paint |
| Scroll, 550 messages | **~5 fps** (16 frames in ~3 s, one core busy) | every wheel step drawn, 5 ms paint, 1.3 s CPU |
| Streaming a reply | smooth, 4 ms paint | smooth, 4 ms paint, ~20% of one core (animations off) |
| Idle | 0% CPU | 0% CPU |

### What works
- **The look:** with the CSS unchanged it matches the real app's colors, bubbles, type, lists, inline code,
  blockquotes, code blocks and composer. Porting markup by class name works.
- Typing in the composer and pressing Enter to send.

### Blitz bugs found (Dioxus 0.7.10 / Blitz 0.2)
1. **Long paragraphs don't wrap in shrink-to-fit bubbles.** The bubble gets the wrapped height, but the text is painted
   as one line running past it. Four CSS workarounds didn't help.
2. **A CSS animation never stops redrawing.** After the typing dots are removed, redraws continue with no frame cap:
   one core (default layout) or two (incremental) stay busy forever. With animations off, CPU drops to 0.
3. **Incremental layout leaves stale areas:** after a streamed reply, the bottom of the window was black and the
   composer was gone.
4. The textarea placeholder isn't drawn.
5. The GPU renderer draws stray divider lines; the CPU renderer doesn't.

### Verdict against the pass/fail numbers

| Rule | Result |
|---|---|
| Memory at most 1/3 of WebView2 | **Pass** with the CPU renderer (~10%); fail with the GPU renderer |
| Text, selection and typing at least as good | **Fail** for now: bugs 1–4. Selection not tested. |
| Claude matches the design without hand fixes | **Pass** for styling: the app's CSS works as is |

**No-go on Dioxus 0.7.10 / Blitz 0.2.** The memory win is real (about 10x), and styling carries over, but the wrapping
and animation bugs would show up on every screen. Dioxus 0.8 and Blitz 0.3 are in alpha/beta (Nov 2026). Re-test by
bumping the versions in `blitz-test/Cargo.toml` and re-applying the one-line `cpu` switch, ideally once Blitz offers
a CPU renderer and a frame cap on Windows itself.

## How it was measured

Scripts: a PowerShell launcher that times the window and sums the memory of Scout.exe plus its WebView2 child
processes, and a small Node script that reads `performance` data through WebView2's debug port
(`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9333`, only for that run).
