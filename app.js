import { count, statsAllowed, setStatsAllowed, onStatsChange } from "./count.js";
import { blobFits, buildFits, buildDecision } from "./budget.js";
import {
  openProject,
  clipToWav,
  rawBlocksToWavs,
  clipFileName,
  FORMATS,
  LIMITS,
  RescueError,
} from "./core.js";

const $ = (id) => document.getElementById(id);
const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
// file name: clean the stem and shorten it so the suffix and extension always survive
const safe = (stem, suffix = ".wav") =>
  (stem
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .trim()
    .slice(0, Math.max(1, 150 - suffix.length)) || "audio") + suffix;
const msg = (e) => (e instanceof RescueError || e instanceof BudgetError ? e.message : "Unexpected error.");
const dur = (n, rate) => {
  const s = n / rate;
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
};
const fileReader = (f) => async (o, n) => new Uint8Array(await f.slice(o, o + n).arrayBuffer());

let proj = null,
  baseName = "",
  req = 0,
  busy = false;

// Memory budget for WAV data: downloads in flight (released 10 s after starting) plus a prepared raw part that is
// waiting for its Save click. save() is the single gate: it refuses (keeping the caller's data) when the new Blob
// would exceed the budget, and WAVs are only built after waitForBudget().
const BLOB_BUDGET = 640 * 1048576,
  RELEASE_MS = 10000;
const B = { outstanding: 0, prepared: 0 };
class BudgetError extends Error {}
function save(parts, name, { fromPrepared = false } = {}) {
  const size = parts.reduce((s, p) => s + p.length, 0);
  if (!blobFits(B, size, { fromPrepared, limit: BLOB_BUDGET }))
    throw new BudgetError(
      "The previous download is still being handed to the browser. Wait a few seconds and click again.",
    );
  let u = null,
    released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (u) URL.revokeObjectURL(u);
    B.outstanding -= size;
  };
  B.outstanding += size;
  try {
    u = URL.createObjectURL(new Blob(parts, { type: "audio/wav" }));
    const a = document.createElement("a");
    a.href = u;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } catch (e) {
    release();
    throw e;
  }
  setTimeout(release, RELEASE_MS);
}
const waitForBudget = async (next) => {
  while (!buildFits(B, next, BLOB_BUDGET)) await new Promise((r) => setTimeout(r, 500));
};
function setBusy(b) {
  busy = b;
  document.querySelectorAll("button, #file").forEach((el) => (el.disabled = b));
}
function warnList(ws) {
  if (!ws.length) return "";
  const shown = ws
    .slice(0, 20)
    .map((w) => `<li>${esc(w)}</li>`)
    .join("");
  return `<div class="note warn" role="status"><b>Some audio could not be read and was replaced by silence:</b><ul>${shown}</ul>${ws.length > 20 ? `…and ${ws.length - 20} more.` : ""}</div>`;
}

$("file").addEventListener("change", async () => {
  const my = ++req,
    files = [...$("file").files];
  proj = null;
  rawReset();
  $("out").hidden = true;
  $("rows").innerHTML = "";
  $("warns").innerHTML = "";
  $("rawout").innerHTML = "";
  if (!files.length) {
    $("status").innerHTML = "";
    return;
  }
  const main = files.filter((f) => /\.aup[34]$/i.test(f.name)),
    wal = files.filter((f) => /\.aup[34]-wal$/i.test(f.name));
  if (main.length !== 1 || wal.length > 1 || main.length + wal.length !== files.length) {
    $("status").innerHTML =
      `<div class="error" role="alert">Select one .aup3 or .aup4 project (and optionally its matching -wal file).</div>`;
    return;
  }
  const f = main[0],
    w = wal[0];
  if (w && w.name.toLowerCase() !== (f.name + "-wal").toLowerCase()) {
    $("status").innerHTML =
      `<div class="error" role="alert">The -wal file must belong to the selected project: expected “${esc(f.name)}-wal”.</div>`;
    return;
  }
  baseName = f.name.replace(/\.aup[34]$/i, "");
  $("status").innerHTML = `<div class="empty" role="status">Reading ${esc(f.name)}…</div>`;
  try {
    const p = await openProject(fileReader(f), f.size, w ? { walRead: fileReader(w), walSize: w.size } : {});
    if (my !== req) return;
    proj = p;
    const src = p.sources.find((s) => s.model),
      errs = p.sources.filter((s) => s.error);
    const clips = [];
    if (src) src.model.tracks.forEach((t, ti) => t.clips.forEach((c, ci) => clips.push({ t, ti, c, ci })));
    $("sum").innerHTML =
      `<div><b>${src ? src.model.tracks.length : 0}</b>tracks</div><div><b>${clips.length}</b>clips</div><div><b>${(f.size / 1048576).toFixed(1)} MB</b>project file</div>${w ? `<div><b>${p.db.walFrames}</b>-wal transactions applied</div>` : ""}`;
    let note = "";
    if (!src)
      note = `<div class="note danger" role="alert">The project's track list could not be read${errs[0] ? ` (${esc(errs[0].error)})` : ""}. Use “Save all audio as WAV” below to rescue the recorded audio.</div>`;
    else if (src.table === "autosave")
      note = `<div class="note info">Clips are taken from Audacity's autosave copy (newest unsaved state).</div>`;
    if (p.db.schemaErrors.length)
      note += `<div class="note warn">Parts of the database index are damaged; some content may be missing.</div>`;
    for (const m of p.db.walWarnings) note += `<div class="note warn">${esc(m)}</div>`;
    if (src) {
      const rates = [...new Set(src.model.tracks.map((t) => t.rate))];
      if (rates.length) $("rate").value = String(Math.round(rates[0]));
    }
    $("warns").innerHTML = note;
    $("clipcard").hidden = !src;
    $("rows").innerHTML = clips.length
      ? clips
          .map((x, i) => {
            const n = x.c.sequences.length
              ? Math.max(
                  0,
                  x.c.sequences[0].numSamples - Math.round((x.c.trimLeft + x.c.trimRight) * x.t.rate),
                )
              : 0;
            const ch = x.c.sequences.length > 1 ? `, ${x.c.sequences.length} channels` : "";
            const act = x.c.error
              ? `<span class="ln">${esc(x.c.error)}</span>`
              : `<button type="button" data-i="${i}">Save WAV</button>`;
            return `<tr><td>${esc(x.t.name || "(unnamed)")}${x.t.channel === 1 ? " (right)" : ""}</td><td>${esc(x.c.name || "(unnamed)")}</td><td>${x.c.error ? "—" : dur(n, x.t.rate)}</td><td>${esc(FORMATS[x.t.format].name)}, ${x.t.rate} Hz${ch}</td><td>${act}</td></tr>`;
          })
          .join("")
      : `<tr><td colspan="5">No clips found in the project.</td></tr>`;
    document.querySelectorAll("button[data-i]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (busy) return;
        const x = clips[+b.dataset.i],
          ws = [];
        if (buildDecision(B, LIMITS.maxClipBytes, BLOB_BUDGET) === "refuse") {
          $("status").innerHTML =
            `<div class="note warn" role="alert">An “all audio” part is prepared and waiting below. Save it first (or choose the project again to cancel), then save this clip.</div>`;
          return;
        }
        setBusy(true);
        $("status").innerHTML = `<div class="empty" role="status">Writing ${esc(x.c.name || "clip")}…</div>`;
        try {
          if (B.outstanding > 0)
            $("status").innerHTML =
              `<div class="empty" role="status">Waiting for the previous download to be handed to the browser…</div>`;
          await waitForBudget(LIMITS.maxClipBytes); // every WAV (clip or raw part) is built only within the same memory budget
          const parts = await clipToWav(proj, x.t, x.c, (m) => ws.push(m));
          const cf = clipFileName(x.ti, x.t, x.ci, x.c).replace(/\.wav$/, ""),
            tag = `${x.ti}_${x.ci}`;
          save(parts, safe(`${baseName} - ${cf}`.slice(0, 120), ` [${tag}].wav`));
          $("status").innerHTML =
            `<div class="empty" role="status">Saved ${esc(x.c.name || "clip")}.</div>${warnList(ws)}`;
          count("audrescue", ws.length ? "clip-partial" : "clip-ok");
        } catch (e) {
          $("status").innerHTML = `<div class="error" role="alert">No WAV was created. ${esc(msg(e))}</div>`;
          count("audrescue", "clip-error");
        } finally {
          setBusy(false);
        }
      }),
    );
    $("out").hidden = false;
    $("status").innerHTML = `<div class="empty" role="status">Read ${esc(f.name)}.</div>`;
    count("audrescue", src ? "run-ok" : "run-nodoc");
  } catch (e) {
    if (my !== req) return;
    $("status").innerHTML = `<div class="error" role="alert">${esc(msg(e))}</div>`;
    count("audrescue", e instanceof RescueError ? "run-rejected" : "run-error");
  }
});

// raw rescue: build one part, then wait for the user to click "Save part N" before building the next one
// (only one part is held in memory; browsers may block several automatic downloads in a row)
let rawGen = null,
  rawPart = null,
  rawStarted = 0,
  rawWarns = [];
function rawReset() {
  rawGen = null;
  rawPart = null;
  B.prepared = 0;
  rawStarted = 0;
  rawWarns = [];
}
async function rawNext() {
  setBusy(true);
  try {
    if (B.outstanding > 0)
      $("rawout").innerHTML =
        `<div class="empty" role="status">Waiting for the previous download to be handed to the browser…</div>`;
    await waitForBudget(LIMITS.maxClipBytes);
    const r = await rawGen.next();
    if (r.done) {
      const left = rawWarns.length
        ? `<div class="note warn" role="status">${rawWarns.map(esc).join("<br>")}</div>`
        : "";
      $("rawout").innerHTML = rawStarted
        ? `<div class="empty" role="status">Done: download started for ${rawStarted} WAV file${rawStarted > 1 ? "s" : ""}. Check your downloads folder.</div>${left}`
        : `<div class="error" role="alert">No readable audio blocks were found.</div>${left}`;
      count("audrescue", rawStarted ? "raw-ok" : "raw-empty");
      rawReset();
      return;
    }
    rawPart = r.value;
    B.prepared = rawPart.parts.reduce((s, p) => s + p.length, 0);
    const mb = (rawPart.parts.reduce((s, p) => s + p.length, 0) / 1048576).toFixed(1);
    $("rawout").innerHTML =
      `<div class="empty" role="status">Part ${rawPart.index} is ready (${mb} MB).</div><div class="row"><button type="button" id="rawsave">Save part ${rawPart.index}</button><span class="ln" id="rawsavemsg" role="status"></span></div>`;
    $("rawsave").addEventListener("click", () => {
      if (!rawPart) return;
      try {
        save(rawPart.parts, safe(`${baseName} - all audio`, ` part ${rawPart.index}.wav`), {
          fromPrepared: true,
        });
        rawStarted++;
      } catch (e) {
        if (e instanceof BudgetError) {
          $("rawsavemsg").textContent = e.message;
          return;
        } // part kept; the user can click again
        $("rawout").innerHTML =
          `<div class="error" role="alert">Saving part ${rawPart.index} failed (download started for ${rawStarted} earlier part${rawStarted === 1 ? "" : "s"}). ${esc(msg(e))}</div>`;
        rawReset();
        return;
      }
      rawPart = null;
      B.prepared = 0;
      rawNext();
    });
  } catch (e) {
    $("rawout").innerHTML =
      `<div class="error" role="alert">${rawStarted ? `Stopped after download started for ${rawStarted} WAV file${rawStarted > 1 ? "s" : ""}; the rest could not be written.` : "No WAV was created."} ${esc(msg(e))}</div>`;
    count("audrescue", "raw-error");
    rawReset();
  } finally {
    setBusy(false);
  }
}
$("raw").addEventListener("click", () => {
  if (!proj || busy) return;
  const rate = Number($("rate").value);
  if (!Number.isInteger(rate) || rate < 1000 || rate > 768000) {
    $("rawout").innerHTML =
      `<div class="error" role="alert">Enter a whole-number sample rate between 1000 and 768000 Hz.</div>`;
    return;
  }
  rawReset();
  rawGen = rawBlocksToWavs(proj, { rate, onWarn: (m) => rawWarns.push(m) });
  $("rawout").innerHTML = `<div class="empty" role="status">Collecting audio blocks…</div>`;
  rawNext();
});

const statsBox = $("stats");
if (statsBox) {
  statsBox.checked = statsAllowed();
  onStatsChange((v) => {
    statsBox.checked = v;
  });
  statsBox.addEventListener("change", () => {
    setStatsAllowed(statsBox.checked);
    if (statsBox.checked) count("audrescue", "view");
  });
}
count("audrescue", "view");
