// node test.mjs  (SAMPLES=dir with real projects + reference WAVs from audacity-project-tools; see README in the pack)
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  openProject,
  clipToWav,
  rawBlocksToWavs,
  clipFileName,
  parseBinaryXml,
  openDatabase,
  readWal,
  projectModel,
  wav,
  FORMATS,
  RescueError,
} from "./core.js";

const S = process.env.SAMPLES;
let n = 0;
const t = async (name, fn) => {
  try {
    await fn();
    n++;
  } catch (e) {
    console.log("FAIL:", name);
    console.log(e);
    process.exit(1);
  }
};
const fileReader = (p) => {
  const fd = fs.openSync(p, "r");
  return {
    size: fs.fstatSync(fd).size,
    read: async (o, k) => {
      const b = Buffer.alloc(k);
      const r = fs.readSync(fd, b, 0, k, o);
      return new Uint8Array(b.buffer, b.byteOffset, r);
    },
  };
};
const memReader = (u8) => ({ size: u8.length, read: async (o, k) => u8.slice(o, o + k) });
const cat = (parts) => Buffer.concat(parts.map((p) => Buffer.from(p.buffer, p.byteOffset, p.length)));
async function clips(path, opts = {}) {
  const r = fileReader(path),
    p = await openProject(r.read, r.size, opts),
    src = p.sources.find((s) => s.model),
    out = {},
    warns = [];
  for (const [ti, tr] of src.model.tracks.entries())
    for (const [ci, c] of tr.clips.entries())
      out[clipFileName(ti, tr, ci, c)] = cat(await clipToWav(p, tr, c, (w) => warns.push(w)));
  return { p, out, warns };
}

const REF = [
  ["dialog-error.aup3", "dialog-error"],
  ["underdark - poem.aup3", "underdark - poem"],
  ["sticker_peel_gpu_use.aup4", "sticker_peel_gpu_use"],
];
if (process.env.BIG) REF.push(["exhaust-pops.aup4", "exhaust-pops"]);
for (const [f, b] of REF)
  await t(`${f}: every clip byte-identical to audacity-project-tools -extract_clips`, async () => {
    const { out, warns } = await clips(`${S}/samples/${f}`);
    const refDir = `${S}/ref/${b}_data/clips`,
      refs = fs.readdirSync(refDir).sort();
    assert.deepEqual(Object.keys(out).sort(), refs);
    assert.equal(warns.length, 0);
    for (const r of refs) assert.ok(out[r].equals(fs.readFileSync(`${refDir}/${r}`)), r);
  });

await t(
  "raw rescue (all blocks, mono) byte-identical to audacity-project-tools -extract_as_mono_track",
  async () => {
    const r = fileReader(`${S}/samples/dialog-error.aup3`),
      p = await openProject(r.read, r.size);
    const files = [];
    for await (const w of rawBlocksToWavs(p, { rate: 44100 })) files.push(cat(w.parts));
    assert.equal(files.length, 1);
    assert.ok(files[0].equals(fs.readFileSync(`${S}/ref/de2_data/mono.wav`)));
  },
);

await t("raw rescue splits long audio into parts below the size limit", async () => {
  const r = fileReader(`${S}/samples/underdark - poem.aup3`),
    p = await openProject(r.read, r.size);
  const sizes = [];
  for await (const w of rawBlocksToWavs(p, { rate: 24000, maxBytes: 2 * 1048576 }))
    sizes.push(cat(w.parts).length - 44);
  assert.ok(sizes.length > 1);
  assert.ok(sizes.every((s) => s <= 2 * 1048576));
});

await t(
  "truncated project: track list lost is reported, raw rescue still recovers the audio that is there",
  async () => {
    const full = fs.readFileSync(`${S}/samples/underdark - poem.aup3`),
      cut = new Uint8Array(full.subarray(0, Math.floor(full.length * 0.6)));
    const r = memReader(cut),
      p = await openProject(r.read, r.size);
    const warns = [];
    let bytes = 0;
    for await (const w of rawBlocksToWavs(p, { rate: 24000, onWarn: (m) => warns.push(m) }))
      bytes += cat(w.parts).length;
    assert.ok(bytes > 1048576, `recovered ${bytes}`);
    const src = p.sources.find((s) => s.model);
    if (src) {
      // if the document survived, clips with missing blocks must come back with warnings, not crash
      const ws = [];
      for (const tr of src.model.tracks)
        for (const c of tr.clips) await clipToWav(p, tr, c, (m) => ws.push(m));
      assert.ok(ws.length > 0);
    } else assert.ok(p.sources.some((s) => s.error) || p.sources.length === 0);
  },
);

await t(
  "-wal file: latest committed changes are applied only when the -wal is given; checksums verified",
  async () => {
    const base = await clips(`${S}/wal.aup3`);
    const w = fileReader(`${S}/wal.aup3-wal`),
      withWal = await clips(`${S}/wal.aup3`, { walRead: w.read, walSize: w.size });
    const k = "0_dialog-error_0_dialog-error.wav";
    assert.ok(base.out[k].equals(fs.readFileSync(`${S}/ref/dialog-error_data/clips/${k}`)));
    const f = withWal.out[k];
    assert.equal(f.length, base.out[k].length);
    assert.equal(f.readFloatLE(44), 0.25);
    assert.equal(f.readFloatLE(f.length - 4), 0.25);
    assert.ok(withWal.p.db.walFrames >= 1);
    const bad = Buffer.from(fs.readFileSync(`${S}/wal.aup3-wal`));
    bad[32 + 24 + 100] ^= 0xff; // damage first frame -> ignored from there on
    const br = memReader(new Uint8Array(bad)),
      damaged = await clips(`${S}/wal.aup3`, { walRead: br.read, walSize: br.size });
    assert.ok(damaged.out[k].equals(base.out[k]));
    assert.equal(damaged.p.db.walFrames, 0);
    const other = fileReader(`${S}/samples/sticker_peel_gpu_use.aup4`);
    await assert.rejects(readWal(other.read, other.size, 4096), /not an SQLite write-ahead log/);
  },
);

await t("not a project / tiny / wrong header rejected clearly", async () => {
  for (const [u8, re] of [
    [new Uint8Array(100), /too small/],
    [new Uint8Array(4096), /not an Audacity 3\/4 project/],
    [
      new TextEncoder().encode("<?xml version='1.0'?><project>".padEnd(2000, " ")),
      /not an Audacity 3\/4 project/,
    ],
  ]) {
    const r = memReader(u8);
    await assert.rejects(openProject(r.read, r.size), re);
  }
});

await t("database page loop or garbage pages do not hang and only throw RescueError", async () => {
  const full = new Uint8Array(fs.readFileSync(`${S}/samples/dialog-error.aup3`)),
    ps = (full[16] << 8) | full[17];
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  for (let i = 0; i < 300; i++) {
    const m = full.slice();
    const pages = Math.floor(m.length / ps);
    for (let j = 0; j < 8; j++) {
      const pg = 1 + Math.floor(rnd() * (pages - 1)),
        off = pg * ps + Math.floor(rnd() * 64);
      m[off] = Math.floor(rnd() * 256);
    }
    if (i % 3 === 0) {
      const pg = 1 + Math.floor(rnd() * (pages - 1));
      m.set([0x05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, pg + 1], pg * ps);
    } // interior page pointing to itself
    const r = memReader(m);
    try {
      const p = await openProject(r.read, r.size);
      for await (const w of rawBlocksToWavs(p, { rate: 44100 })) void w;
      for (const s of p.sources)
        if (s.model) for (const tr of s.model.tracks) for (const c of tr.clips) await clipToWav(p, tr, c);
    } catch (e) {
      assert.ok(e instanceof RescueError, `${i}: ${e && e.stack}`);
    }
  }
});

await t("binary project document fuzz: only RescueError, never another exception", async () => {
  const r = fileReader(`${S}/samples/dialog-error.aup3`),
    db = await openDatabase(r.read, r.size);
  const p = await openProject(r.read, r.size);
  assert.ok(p.sources[0].model);
  const { scanTable } = await import("./core.js");
  let doc;
  for await (const row of scanTable(db, db.tables.get("project"))) {
    const b = row.values.filter((v) => v instanceof Uint8Array);
    doc = Buffer.concat(b.map((x) => Buffer.from(x)));
  }
  let seed = 11;
  const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
  for (let i = 0; i < 2000; i++) {
    const m = new Uint8Array(doc);
    for (let j = 0; j < 1 + (i % 6); j++) m[Math.floor(rnd() * m.length)] = Math.floor(rnd() * 256);
    const cut = i % 5 === 0 ? m.subarray(0, Math.floor(rnd() * m.length)) : m;
    try {
      parseBinaryXml(cut);
    } catch (e) {
      assert.ok(e instanceof RescueError, `${i}: ${e && e.stack}`);
    }
  }
});

// ---- R2 regression (GPT R1) ----
await t(
  "AUD-01/02/03: WAL commit size limits pages; ignored frames and ownership caveat reported",
  async () => {
    const w = fileReader(`${S}/wal.aup3-wal`),
      m = fileReader(`${S}/wal.aup3`);
    const r = await readWal(w.read, w.size, 4096);
    assert.ok(r.dbPages > 0 && r.frames >= 1 && r.ignored === 0);
    const db = await openDatabase(m.read, m.size, { walRead: w.read, walSize: w.size });
    assert.equal(db.pageCount, r.dbPages);
    assert.ok(db.walWarnings.some((x) => /cannot prove/.test(x)));
    const extra = Buffer.concat([fs.readFileSync(`${S}/wal.aup3-wal`), Buffer.alloc(4096 + 24, 7)]),
      er = memReader(new Uint8Array(extra));
    const r2 = await readWal(er.read, er.size, 4096);
    assert.equal(r2.ignored, 1);
    const db2 = await openDatabase(m.read, m.size, { walRead: er.read, walSize: er.size });
    assert.ok(db2.walWarnings.some((x) => /1 frame/.test(x)));
  },
);
await t("AUD-04: overflow chain that loops back is rejected (no duplicated audio)", async () => {
  const full = new Uint8Array(fs.readFileSync(`${S}/samples/dialog-error.aup3`)),
    ps = 4096;
  // every overflow page starts with the next page number; point the first overflow page of a long block to itself
  const r0 = memReader(full),
    db = await openDatabase(r0.read, r0.size);
  let hit = 0;
  const m = full.slice();
  for (let pg = 2; pg <= db.pageCount && !hit; pg++) {
    const b = full.subarray((pg - 1) * ps, pg * ps);
    const nx = ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
    if (nx === pg + 1 && ![2, 5, 10, 13].includes(b[0])) {
      m.set([(pg >>> 24) & 255, (pg >>> 16) & 255, (pg >>> 8) & 255, pg & 255], (pg - 1) * ps);
      hit = pg;
    }
  }
  assert.ok(hit, "found an overflow page");
  const r = memReader(m),
    p = await openProject(r.read, r.size),
    src = p.sources.find((s) => s.model),
    ws = [];
  for (const tr of src.model.tracks) for (const c of tr.clips) await clipToWav(p, tr, c, (x) => ws.push(x));
  assert.ok(
    ws.some((x) => /overflow chain/.test(x)),
    ws.join("|"),
  );
});
const X = (tag, attrs, children = []) => ({ tag, attrs, children });
const proj = (clipKids, clipAttrs = {}) => ({
  children: [
    X("project", {}, [
      X("wavetrack", { name: "T", rate: 100, sampleformat: 0x0004000f }, [
        X("waveclip", { name: "C", ...clipAttrs }, clipKids),
      ]),
    ]),
  ],
});
const seq = (num, blocks) =>
  X(
    "sequence",
    { numsamples: num, sampleformat: 0x0004000f },
    blocks.map(([start, length, blockid]) =>
      X("waveblock", length === undefined ? { start, blockid } : { start, length, blockid }),
    ),
  );
await t("AUD-05: binary document ending inside an element is rejected", async () => {
  const enc = (s) => [...new TextEncoder().encode(s)];
  const doc = [0, 1, 15, 1, 0, 7, 0, ...enc("project"), 1, 1, 0];
  assert.throws(() => parseBinaryXml(Uint8Array.from(doc)), /ends inside an element/);
  assert.ok(parseBinaryXml(Uint8Array.from([...doc, 2, 1, 0])).children[0].tag === "project");
});
await t(
  "AUD-06: gaps, overlaps, bad totals and bad trims mark the clip damaged instead of writing wrong audio",
  async () => {
    const ok = projectModel(
      proj([
        seq(10, [
          [0, 4, 1],
          [4, 6, 2],
        ]),
      ]),
    );
    assert.equal(ok.tracks[0].clips[0].error, null);
    const legacy = projectModel(
      proj([
        seq(10, [
          [0, undefined, 1],
          [4, undefined, 2],
        ]),
      ]),
    );
    assert.deepEqual(
      legacy.tracks[0].clips[0].sequences[0].blocks.map((b) => b.length),
      [4, 6],
    );
    for (const [kids, attrs, re] of [
      [
        [
          seq(10, [
            [0, 4, 1],
            [5, 5, 2],
          ]),
        ],
        {},
        /gap/,
      ],
      [
        [
          seq(10, [
            [0, 4, 1],
            [3, 7, 2],
          ]),
        ],
        {},
        /overlapping/,
      ],
      [[seq(10, [[0, 4, 1]])], {}, /add up/],
      [[seq(1.5, [])], {}, /sample count/],
      [[seq(10, [[0, 10, 1]])], { trimLeft: -1 }, /trim/],
      [[], {}, /no audio sequence/],
    ]) {
      const c = projectModel(proj(kids, attrs)).tracks[0].clips[0];
      assert.match(c.error, re);
      await assert.rejects(clipToWav({ db: null }, { format: 0x0004000f, rate: 100 }, c), RescueError);
    }
    const c = projectModel(proj([seq(10, [[0, 10, -1]])], { trimLeft: 0.06, trimRight: 0.05 })).tracks[0]
      .clips[0];
    await assert.rejects(clipToWav({ db: null }, { format: 0x0004000f, rate: 100 }, c), /trims are longer/);
  },
);
await t(
  "AUD-07: a clip with two sequences becomes one 2-channel interleaved WAV (silent blocks)",
  async () => {
    const c = projectModel(proj([seq(3, [[0, 3, -1]]), seq(2, [[0, 2, -1]])])).tracks[0].clips[0];
    const out = cat(await clipToWav({ db: null }, { format: 0x0004000f, rate: 100 }, c));
    assert.equal(out.readUInt16LE(22), 2);
    assert.equal(out.readUInt32LE(40), 3 * 2 * 4);
    assert.equal(out.length, 44 + 24);
  },
);
await t("AUD-08/09: unknown block format refused; odd-length data padded (RIFF size even)", async () => {
  const f24 = FORMATS[0x00040001],
    w = cat(wav([new Uint8Array(3)], f24, 8000, 1));
  assert.equal(w.length, 48);
  assert.equal(w.readUInt32LE(40), 3);
  assert.equal(w.readUInt32LE(4), 40);
  // badfmt.aup3 = dialog-error.aup3 with block 3's sampleformat set to an unknown value (via sqlite3)
  const r = fileReader(`${S}/badfmt.aup3`),
    p = await openProject(r.read, r.size),
    src = p.sources.find((s) => s.model),
    ws = [];
  const out = cat(await clipToWav(p, src.model.tracks[0], src.model.tracks[0].clips[0], (m) => ws.push(m)));
  assert.ok(ws.some((m) => /unknown sample format; \d+ samples replaced by silence/.test(m)));
  assert.ok(out.subarray(44).every((x) => x === 0));
  const rw = [];
  let parts = 0;
  for await (const w of rawBlocksToWavs(p, { rate: 44100, onWarn: (m) => rw.push(m) })) parts++;
  assert.equal(parts, 1);
  assert.ok(rw.some((m) => /1 damaged or unreadable parts/.test(m)));
});
await t(
  "AUD-11/12: raw rescue validates the sample rate and reports left-out parts as left out",
  async () => {
    const r = fileReader(`${S}/samples/dialog-error.aup3`),
      p = await openProject(r.read, r.size);
    for (const rate of [0, 999, 44100.5, 800000, NaN])
      await assert.rejects(
        (async () => {
          for await (const w of rawBlocksToWavs(p, { rate })) void w;
        })(),
        /sample rate/,
      );
    const full = fs.readFileSync(`${S}/samples/underdark - poem.aup3`),
      cut = new Uint8Array(full.subarray(0, Math.floor(full.length * 0.6)));
    const cr = memReader(cut),
      cp = await openProject(cr.read, cr.size),
      ws = [];
    for await (const w of rawBlocksToWavs(cp, { rate: 24000, onWarn: (m) => ws.push(m) })) void w;
    assert.ok(ws.length === 1 && /left out \(not included/.test(ws[0]), ws.join("|"));
  },
);

// ---- R3 regression (GPT R2) ----
await t(
  "AUD-R2-01: interleaved size checked before allocation; channel limit; unequal channel lengths warned",
  async () => {
    const many = projectModel(proj(Array.from({ length: 33 }, () => seq(1, [[0, 1, -1]])))).tracks[0]
      .clips[0];
    await assert.rejects(clipToWav({ db: null }, { format: 0x0004000f, rate: 100 }, many), /at most 32/);
    const big = projectModel(proj([seq(100000000, [[0, 100000000, -1]]), seq(1, [[0, 1, -1]])])).tracks[0]
      .clips[0];
    await assert.rejects(
      clipToWav({ db: null }, { format: 0x0004000f, rate: 100 }, big),
      /longer than this tool writes/,
    );
    const ws = [],
      c = projectModel(proj([seq(3, [[0, 3, -1]]), seq(2, [[0, 2, -1]])])).tracks[0].clips[0];
    await clipToWav({ db: null }, { format: 0x0004000f, rate: 100 }, c, (m) => ws.push(m));
    assert.ok(ws.some((m) => /different lengths/.test(m)));
  },
);
await t("AUD-R2-03: cell pointers into the pointer table or the reserved area are rejected", async () => {
  const full = new Uint8Array(fs.readFileSync(`${S}/samples/dialog-error.aup3`)),
    ps = 4096;
  const r0 = memReader(full),
    db0 = await openDatabase(r0.read, r0.size),
    root = db0.tables.get("sampleblocks");
  const m = full.slice(),
    o = (root - 1) * ps,
    type = m[o],
    hs = type === 5 ? 12 : 8;
  m[o + hs] = 0;
  m[o + hs + 1] = hs; // first cell pointer -> inside the header/pointer area
  const r = memReader(m),
    p = await openProject(r.read, r.size),
    ws = [];
  for await (const w of rawBlocksToWavs(p, { rate: 44100, onWarn: (x) => ws.push(x) })) void w;
  assert.ok(ws.some((x) => /left out/.test(x)));
  const m2 = full.slice();
  m2[20] = 64; // 64 reserved bytes per page: real cells now reach into the reserved area
  // the real cells now sit inside the reserved area: they must be reported and left out, never read
  const r2 = memReader(m2),
    p2 = await openProject(r2.read, r2.size),
    w2 = [];
  let parts2 = 0;
  assert.ok(p2.db.schemaErrors.length >= 1);
  assert.ok(!p2.db.tables.has("project") && p2.sources.length === 0);
  for await (const w of rawBlocksToWavs(p2, { rate: 44100, onWarn: (x) => w2.push(x) })) parts2++;
  assert.equal(parts2, 0);
  assert.ok(
    w2.some((x) => /2 damaged or unreadable parts/.test(x)),
    w2.join("|"),
  );
  // child pointer whose 4 bytes cross the usable end: interior page with a cell pointer at usable-2
  const m3 = full.slice(),
    o3 = (root - 1) * ps;
  if (m3[o3] === 5) {
    const q = 12;
    const v = 4096 - 2;
    m3[o3 + q] = v >> 8;
    m3[o3 + q + 1] = v & 255;
    const r3 = memReader(m3),
      p3 = await openProject(r3.read, r3.size),
      w3 = [];
    for await (const w of rawBlocksToWavs(p3, { rate: 44100, onWarn: (x) => w3.push(x) })) void w;
    assert.ok(w3.some((x) => /left out/.test(x)));
  }
});

// ---- R6 regression (GPT R5): page memory budget (budget.js is the logic app.js uses) ----
await t("AUD-R5-01: prepared raw part + clip download + raw save can never exceed the budget", async () => {
  const { blobFits, buildFits } = await import("./budget.js");
  const MB = 1048576,
    L = 640 * MB,
    st = { outstanding: 0, prepared: 0 };
  st.prepared = 512 * MB; // a raw part is prepared and waiting for its Save click
  assert.equal(buildFits(st, 512 * MB, L), false); // a clip WAV may not be built meanwhile (clip handler waits)
  assert.equal(blobFits(st, 512 * MB, { limit: L }), false); // and save() would refuse a non-prepared Blob of that size
  assert.equal(blobFits(st, 512 * MB, { fromPrepared: true, limit: L }), true); // the prepared part itself may be saved
  st.outstanding = 512 * MB;
  st.prepared = 0; // raw part handed to the browser
  assert.equal(buildFits(st, 512 * MB, L), false); // next WAV waits until that Blob is released
  st.outstanding = 0;
  assert.equal(buildFits(st, 512 * MB, L), true);
  // the reported sequence: raw part prepared, then a clip Blob is in flight, then the raw part is saved -> refused, part kept
  st.prepared = 512 * MB;
  st.outstanding = 200 * MB;
  assert.equal(blobFits(st, 512 * MB, { fromPrepared: true, limit: L }), false);
  // small files are never blocked when nothing else is held
  assert.equal(blobFits({ outstanding: 0, prepared: 0 }, 700 * MB, { limit: L }), true);
});

// ---- R7 regression (GPT R6): no deadlock between a prepared raw part and a clip save ----
await t(
  "AUD-R6-01: a clip request blocked by a prepared raw part is refused at once (never waits); timers-only waits end",
  async () => {
    const { buildDecision } = await import("./budget.js");
    const MB = 1048576,
      L = 640 * MB;
    assert.equal(buildDecision({ outstanding: 0, prepared: 512 * MB }, 512 * MB, L), "refuse"); // the reported deadlock case
    assert.equal(buildDecision({ outstanding: 512 * MB, prepared: 0 }, 512 * MB, L), "wait"); // released by its timer
    assert.equal(buildDecision({ outstanding: 0, prepared: 0 }, 512 * MB, L), "ok");
    assert.equal(buildDecision({ outstanding: 0, prepared: 1 * MB }, 1 * MB, L), "ok");
    // in every "wait" state, releasing all in-flight Blobs (what the timers do) makes the request fit, so waiting ends
    for (const o of [1, 100, 300, 512, 640])
      for (const p of [0])
        for (const n of [1, 256, 512]) {
          const st = { outstanding: o * MB, prepared: p * MB };
          if (buildDecision(st, n * MB, L) === "wait")
            assert.equal(buildDecision({ outstanding: 0, prepared: st.prepared }, n * MB, L), "ok");
        }
    // and the app uses the decision before disabling any button (source check)
    const app = fs.readFileSync(new URL("./app.js", import.meta.url), "utf8");
    const i = app.indexOf('buildDecision(B, LIMITS.maxClipBytes, BLOB_BUDGET) === "refuse"'),
      j = app.indexOf("setBusy(true);", i);
    assert.ok(i > 0 && j > i && app.slice(i, j).includes("return;"));
  },
);
console.log(`ALL OK (${n} tests)`);
