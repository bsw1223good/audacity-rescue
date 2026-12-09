# audacity-rescue

Free browser tool that saves the audio of an Audacity 3/4 project (`.aup3` / `.aup4`) as WAV files, for projects that Audacity cannot open. It runs entirely in the browser; the project is read locally and not uploaded or modified.

Live page: https://bsw1223good.github.io/audacity-rescue/

## Source layout

There is no build step and no minification: the files in this repository are exactly what the page loads.

| File | What it does |
|---|---|
| `core.js` | No DOM. A small read-only SQLite reader that reads the project page by page through `File.slice` (with optional `-wal` support), a decoder for Audacity's binary project document (`dict` + `doc`), the track/clip/sequence/block model, and WAV writing. `rawBlocksToWavs` is the fallback that writes every readable sample block in block-id order. |
| `app.js` | The page: file selection, clip list, downloads, and the memory budget for downloads in flight. |
| `budget.js` | The budget rules used by `app.js`, kept separate so they can be tested. |
| `count.js` | Optional, off-by-default usage counter (hits.sh). |
| `test.mjs` | Node tests (`node test.mjs` with `SAMPLES=<dir>`). |

## How it was verified

The output was compared byte-for-byte with `audacity-project-tools -extract_clips` and `-extract_as_mono_track` (built locally from https://github.com/audacity/audacity-project-tools) on real `.aup3` and `.aup4` projects, including a 418 MB project. The tests also cover truncated files, `-wal` handling, damaged pages and fuzzed project documents. The sample projects and reference WAVs are not included in this repository.

## Limits

It does not repair the project and does not apply effects, envelopes, pitch/speed changes or timeline positions. Damaged or missing audio may be skipped or replaced with silence; recovery is not guaranteed.

Not affiliated with Audacity or Muse Group. MIT licence.
