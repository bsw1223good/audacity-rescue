// Audacity project (.aup3 / .aup4) audio rescue — core (no DOM).
// Reads the project's SQLite database page by page through an async reader (read(offset, length) -> Uint8Array),
// so multi-gigabyte projects never have to be loaded into memory at once. Never writes to the input.
export const VERSION = "1.0.0";
export const LIMITS = {
  maxXml: 64 * 1048576, // decoded project document
  maxBlockBytes: 64 * 1048576, // one sample block
  maxClipBytes: 512 * 1048576, // one WAV (keeps browser memory bounded; header field is 32-bit)
  maxPages: 4 * 1048576,
  maxTreeDepth: 40,
  maxXmlNodes: 2000000,
  maxChannels: 32, // elements + attributes in the project document
};
export class RescueError extends Error {}
const bad = (m) => {
  throw new RescueError(m);
};

export const FORMATS = {
  0x00020001: { name: "16-bit", bytes: 2, disk: 2, wav: 1 },
  0x00040001: { name: "24-bit", bytes: 3, disk: 4, wav: 1 },
  0x0004000f: { name: "32-bit float", bytes: 4, disk: 4, wav: 3 },
};

// ---------------------------------------------------------------- WAL (write-ahead log), optional
// Returns Map(pageNumber -> byte offset of the page image in the WAL) for the last committed transaction,
// following the SQLite WAL format (salts must match the header, checksums are verified frame by frame).
// Returns the page map of the last committed transaction (pageNumber -> byte offset of the page image in the WAL),
// the database size in pages recorded by that commit, and counts of applied / ignored frames. Follows the SQLite WAL
// format: salts must match the header and checksums are verified frame by frame; reading stops at the first bad frame.
export async function readWal(read, size, pageSize, maxPages = LIMITS.maxPages) {
  const map = new Map();
  let dbPages = 0;
  if (!size || size < 32) return { map, frames: 0, ignored: 0, dbPages };
  const h = await read(0, 32),
    dv = new DataView(h.buffer, h.byteOffset, 32);
  const magic = dv.getUint32(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) bad("The -wal file is not an SQLite write-ahead log.");
  const bigEndian = magic === 0x377f0683,
    ps = dv.getUint32(8);
  if (ps !== pageSize) bad("The -wal file does not belong to this project (different page size).");
  const salt1 = dv.getUint32(16),
    salt2 = dv.getUint32(20);
  let [s0, s1] = walChecksum(h.subarray(0, 24), 0, 0, bigEndian);
  if (s0 !== dv.getUint32(24) || s1 !== dv.getUint32(28)) bad("The -wal file header is damaged.");
  const frameSize = 24 + ps,
    total = Math.floor((size - 32) / frameSize),
    pending = new Map();
  let frames = 0,
    used = 0;
  for (let i = 0; i < total; i++) {
    const off = 32 + i * frameSize;
    const fh = await read(off, 24),
      fdv = new DataView(fh.buffer, fh.byteOffset, 24);
    if (fdv.getUint32(8) !== salt1 || fdv.getUint32(12) !== salt2) break;
    const page = await read(off + 24, ps);
    [s0, s1] = walChecksum(fh.subarray(0, 8), s0, s1, bigEndian);
    [s0, s1] = walChecksum(page, s0, s1, bigEndian);
    if (s0 !== fdv.getUint32(16) || s1 !== fdv.getUint32(20)) break;
    const pg = fdv.getUint32(0);
    if (pg < 1 || pg > maxPages) break;
    pending.set(pg, off + 24);
    const commit = fdv.getUint32(4);
    if (commit !== 0) {
      if (commit > maxPages) break;
      for (const [k, v] of pending) map.set(k, v);
      pending.clear();
      for (const k of [...map.keys()]) if (k > commit) map.delete(k); // pages cut off by this commit
      dbPages = commit;
      frames++;
      used = i + 1;
    }
  }
  return { map, frames, ignored: total - used, dbPages };
}
function walChecksum(b, s0, s1, bigEndian) {
  const dv = new DataView(b.buffer, b.byteOffset, b.length);
  for (let i = 0; i + 8 <= b.length; i += 8) {
    s0 = (s0 + dv.getUint32(i, !bigEndian) + s1) >>> 0;
    s1 = (s1 + dv.getUint32(i + 4, !bigEndian) + s0) >>> 0;
  }
  return [s0, s1];
}

// ---------------------------------------------------------------- SQLite reader
export async function openDatabase(read, size, opts = {}) {
  if (size < 512) bad("This file is too small to be an Audacity project.");
  const h = await read(0, 100);
  if (new TextDecoder("latin1").decode(h.subarray(0, 16)) !== "SQLite format 3\u0000")
    bad(
      "This is not an Audacity 3/4 project (.aup3 / .aup4): the SQLite database header is missing. Audacity 2 projects (.aup) are a different format.",
    );
  const dv = new DataView(h.buffer, h.byteOffset, 100);
  let pageSize = dv.getUint16(16);
  if (pageSize === 1) pageSize = 65536;
  if (pageSize < 512 || pageSize & (pageSize - 1)) bad("Damaged project: invalid page size.");
  const usable = pageSize - h[20];
  if (usable < 480) bad("Damaged project: invalid reserved space.");
  if (dv.getUint32(56) !== 1 && dv.getUint32(56) !== 0) bad("Unsupported database text encoding.");
  const filePages = Math.floor(size / pageSize);
  if (filePages > LIMITS.maxPages) bad("The project is too large for this browser tool.");
  let wal = { map: new Map(), frames: 0, ignored: 0, dbPages: 0 };
  const walWarnings = [];
  if (opts.walRead) {
    wal = await readWal(opts.walRead, opts.walSize, pageSize);
    walWarnings.push(
      "The tool cannot prove that the -wal file belongs to this project; it only checks the page size and the log's own checksums. Use the -wal that was next to this project.",
    );
    if (h[18] !== 2 || h[19] !== 2)
      walWarnings.push(
        "The project header says it is not in write-ahead-log mode, so this -wal file may be stale or from another project.",
      );
    if (wal.ignored)
      walWarnings.push(
        `${wal.ignored} frame(s) of the -wal file were ignored (damaged, from an older session, or not committed).`,
      );
  }
  // a committed WAL transaction records the database size; otherwise the main file decides
  const pageCount = wal.frames ? wal.dbPages : filePages;
  const cache = new Map();
  async function page(n) {
    if (!Number.isInteger(n) || n < 1 || n > pageCount)
      bad(`Damaged project: page ${n} is outside the file (the file may be truncated).`);
    if (cache.has(n)) {
      const p = cache.get(n);
      cache.delete(n);
      cache.set(n, p);
      return p;
    }
    const w = wal.map.get(n);
    const p = w !== undefined ? await opts.walRead(w, pageSize) : await read((n - 1) * pageSize, pageSize);
    if (p.length !== pageSize) bad(`Damaged project: page ${n} is incomplete (the file may be truncated).`);
    cache.set(n, p);
    if (cache.size > 256) cache.delete(cache.keys().next().value);
    return p;
  }
  const db = { pageSize, usable, pageCount, page, walFrames: wal.frames, walWarnings };
  const master = new Map();
  const schemaErrors = [];
  for await (const { values } of scanTable(db, 1, LIMITS.maxXml, (e) => schemaErrors.push(e.message))) {
    if (values[0] === "table" && typeof values[1] === "string" && Number.isInteger(values[3]))
      master.set(values[1], values[3]);
  }
  db.tables = master;
  db.schemaErrors = schemaErrors;
  return db;
}

function varint(b, p, end = b.length) {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    const c = p + i < end ? b[p + i] : undefined;
    if (c === undefined) bad("Damaged project: record runs past the page.");
    v = v * 128 + (c & 0x7f);
    if (!(c & 0x80)) return [v, p + i + 1];
  }
  const c = p + 8 < end ? b[p + 8] : undefined;
  if (c === undefined) bad("Damaged project: record runs past the page.");
  return [v * 256 + c, p + 9];
}
function header(db, n, b) {
  const o = n === 1 ? 100 : 0,
    t = b[o];
  if (![2, 5, 10, 13].includes(t)) bad(`Damaged project: page ${n} is not a valid database page.`);
  const cells = (b[o + 3] << 8) | b[o + 4],
    hs = t === 5 || t === 2 ? 12 : 8;
  const ptr = (i) => {
    const q = o + hs + i * 2;
    const v = (b[q] << 8) | b[q + 1];
    if (v < o + hs + cells * 2 || v >= db.usable) bad(`Damaged project: bad cell pointer on page ${n}.`);
    return v;
  };
  const right =
    t === 5 || t === 2 ? ((b[o + 8] << 24) | (b[o + 9] << 16) | (b[o + 10] << 8) | b[o + 11]) >>> 0 : 0;
  if (o + hs + cells * 2 > db.usable) bad(`Damaged project: too many cells on page ${n}.`);
  return { t, cells, ptr, right };
}
// payload of a table-leaf cell, following overflow pages
async function payload(db, b, p, total, maxBytes) {
  if (total > maxBytes) bad("A database record is larger than this tool accepts.");
  const U = db.usable,
    X = U - 35,
    M = Math.floor(((U - 12) * 32) / 255) - 23;
  let local = total;
  if (total > X) {
    local = M + ((total - M) % (U - 4));
    if (local > X) local = M;
  }
  if (p + local > db.usable) bad("Damaged project: record runs past the page.");
  if (local === total) return b.subarray(p, p + total);
  const out = new Uint8Array(total);
  out.set(b.subarray(p, p + local));
  if (p + local + 4 > db.usable) bad("Damaged project: record runs past the page.");
  let got = local,
    next =
      ((b[p + local] << 24) | (b[p + local + 1] << 16) | (b[p + local + 2] << 8) | b[p + local + 3]) >>> 0;
  const seen = new Set();
  while (got < total) {
    if (!next || next > db.pageCount || seen.has(next))
      bad("Damaged project: a record's overflow chain is broken.");
    seen.add(next);
    const ob = await db.page(next),
      n = Math.min(U - 4, total - got);
    out.set(ob.subarray(4, 4 + n), got);
    got += n;
    next = ((ob[0] << 24) | (ob[1] << 16) | (ob[2] << 8) | ob[3]) >>> 0;
  }
  if (next !== 0) bad("Damaged project: a record's overflow chain does not end where expected.");
  return out;
}
function decodeRecord(rec) {
  let [hl, p] = varint(rec, 0);
  const types = [];
  if (hl > rec.length) bad("Damaged project: invalid record header.");
  while (p < hl) {
    let t;
    [t, p] = varint(rec, p);
    types.push(t);
  }
  const vals = [];
  let q = hl;
  const dv = new DataView(rec.buffer, rec.byteOffset, rec.length);
  for (const t of types) {
    if (t === 0) vals.push(null);
    else if (t >= 1 && t <= 6) {
      const n = [0, 1, 2, 3, 4, 6, 8][t];
      if (q + n > rec.length) bad("Damaged project: record value runs past its end.");
      let v = rec[q] & 0x80 ? -1n : 0n;
      for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(rec[q + i]);
      v = BigInt.asIntN(n * 8, v);
      vals.push(Number(v));
      q += n;
    } else if (t === 7) {
      if (q + 8 > rec.length) bad("Damaged project: record value runs past its end.");
      vals.push(dv.getFloat64(q));
      q += 8;
    } else if (t === 8 || t === 9) vals.push(t - 8);
    else if (t >= 12) {
      const n = Math.floor((t - 12) / 2);
      if (q + n > rec.length) bad("Damaged project: record value runs past its end.");
      const s = rec.subarray(q, q + n);
      vals.push(t % 2 ? new TextDecoder().decode(s) : s);
      q += n;
    } else bad("Damaged project: invalid record type.");
  }
  return vals;
}
// iterate all rows of a table b-tree in rowid order
// onError (optional): called with the error for an unreadable page or row, which is then skipped instead of stopping
export async function* scanTable(db, root, maxRecord = LIMITS.maxXml, onError = null) {
  const seen = new Set();
  async function* walk(n, depth) {
    let b, h;
    try {
      if (depth > LIMITS.maxTreeDepth || seen.has(n))
        bad("Damaged project: database tree is too deep (loop?).");
      seen.add(n);
      b = await db.page(n);
      h = header(db, n, b);
      if (h.t !== 13 && h.t !== 5) bad(`Damaged project: page ${n} is not part of a table.`);
    } catch (e) {
      if (!onError || !(e instanceof RescueError)) throw e;
      onError(e);
      return;
    }
    if (h.t === 13) {
      for (let i = 0; i < h.cells; i++) {
        let row;
        try {
          let p = h.ptr(i),
            size,
            rowid;
          [size, p] = varint(b, p, db.usable);
          [rowid, p] = varint(b, p, db.usable);
          row = { rowid, values: decodeRecord(await payload(db, b, p, size, maxRecord)) };
        } catch (e) {
          if (!onError || !(e instanceof RescueError)) throw e;
          onError(e);
          continue;
        }
        yield row;
      }
    } else if (h.t === 5) {
      for (let i = 0; i < h.cells; i++) {
        let p;
        try {
          p = h.ptr(i);
        } catch (e) {
          if (!onError || !(e instanceof RescueError)) throw e;
          onError(e);
          continue;
        }
        if (p + 4 > db.usable) {
          const e = new RescueError(`Damaged project: bad child pointer on page ${n}.`);
          if (!onError) throw e;
          onError(e);
          continue;
        }
        const child = ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
        yield* walk(child, depth + 1);
      }
      yield* walk(h.right, depth + 1);
    }
  }
  yield* walk(root, 0);
}
// find one row by rowid
export async function findRow(db, root, rowid, maxRecord) {
  let n = root;
  for (let depth = 0; depth <= LIMITS.maxTreeDepth; depth++) {
    const b = await db.page(n),
      h = header(db, n, b);
    if (h.t === 13) {
      let lo = 0,
        hi = h.cells - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        let p = h.ptr(mid),
          size,
          r;
        [size, p] = varint(b, p, db.usable);
        [r, p] = varint(b, p, db.usable);
        if (r === rowid) return decodeRecord(await payload(db, b, p, size, maxRecord));
        if (r < rowid) lo = mid + 1;
        else hi = mid - 1;
      }
      return null;
    }
    if (h.t !== 5) bad(`Damaged project: page ${n} is not part of a table.`);
    let next = h.right,
      lo = 0,
      hi = h.cells - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1,
        p = h.ptr(mid);
      if (p + 4 > db.usable) bad(`Damaged project: bad child pointer on page ${n}.`);
      const [key] = varint(b, p + 4, db.usable);
      if (rowid <= key) {
        next = ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0;
        hi = mid - 1;
      } else lo = mid + 1;
    }
    n = next;
  }
  bad("Damaged project: database tree is too deep (loop?).");
}

// ---------------------------------------------------------------- Audacity binary XML
export function parseBinaryXml(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.length),
    names = new Map();
  let p = 0,
    charSize = 0;
  const need = (n) => {
    if (p + n > buf.length) bad("Damaged project document (it ends early).");
  };
  const u8 = () => {
      need(1);
      return buf[p++];
    },
    u16 = () => {
      need(2);
      const v = dv.getUint16(p, true);
      p += 2;
      return v;
    },
    u32 = () => {
      need(4);
      const v = dv.getUint32(p, true);
      p += 4;
      return v;
    };
  const str = (useInt) => {
    if (!charSize) bad("Damaged project document (character size missing).");
    const n = useInt ? u32() : u16();
    need(n);
    const s = buf.subarray(p, p + n);
    p += n;
    if (charSize === 1) return new TextDecoder().decode(s);
    if (charSize === 2) return new TextDecoder("utf-16le").decode(s);
    if (charSize === 4) {
      let out = "";
      const d = new DataView(s.buffer, s.byteOffset, s.length);
      for (let i = 0; i + 4 <= n; i += 4) {
        const c = d.getUint32(i, true);
        out += c <= 0x10ffff ? String.fromCodePoint(c) : "�";
      }
      return out;
    }
    bad("Damaged project document (invalid character size).");
  };
  const name = (id) => {
    if (!names.has(id)) bad("Damaged project document (unknown name).");
    return names.get(id);
  };
  const root = { tag: "#root", attrs: {}, children: [] },
    stack = [root];
  let open = null,
    nodes = 0;
  const flush = () => {
    open = null;
  };
  while (p < buf.length) {
    const op = u8();
    if (++nodes > LIMITS.maxXmlNodes) bad("The project document is too complex for this tool.");
    switch (op) {
      case 0:
        charSize = u8();
        break;
      case 1: {
        const el = { tag: name(u16()), attrs: {}, children: [] };
        stack[stack.length - 1].children.push(el);
        stack.push(el);
        open = el;
        if (stack.length > 200) bad("Damaged project document (too deeply nested).");
        break;
      }
      case 2: {
        const t = name(u16());
        if (stack.length < 2 || stack[stack.length - 1].tag !== t)
          bad("Damaged project document (mismatched tags).");
        stack.pop();
        flush();
        break;
      }
      case 3: {
        const id = u16();
        attr(id, str(true));
        break;
      }
      case 4: {
        const id = u16();
        need(4);
        attr(id, dv.getInt32(p, true));
        p += 4;
        break;
      }
      case 5: {
        const id = u16();
        attr(id, u8() !== 0);
        break;
      }
      case 6: {
        const id = u16();
        need(4);
        attr(id, dv.getInt32(p, true));
        p += 4;
        break;
      }
      case 7: {
        const id = u16();
        need(8);
        attr(id, Number(dv.getBigInt64(p, true)));
        p += 8;
        break;
      }
      case 8: {
        const id = u16();
        attr(id, u32());
        break;
      }
      case 9: {
        const id = u16();
        need(8);
        attr(id, dv.getFloat32(p, true));
        p += 8;
        break;
      }
      case 10: {
        const id = u16();
        need(12);
        attr(id, dv.getFloat64(p, true));
        p += 12;
        break;
      }
      case 11:
      case 12:
        flush();
        str(true);
        break;
      case 13:
      case 14:
        break;
      case 15: {
        const id = u16();
        names.set(id, str(false));
        break;
      }
      case 16: {
        const id = u16();
        const n = u32();
        need(n);
        attr(id, buf.subarray(p, p + n));
        p += n;
        break;
      }
      default:
        bad("Damaged project document (unknown entry).");
    }
  }
  function attr(id, v) {
    if (!open) bad("Damaged project document (attribute outside a tag).");
    open.attrs[name(id)] = v;
  }
  if (stack.length !== 1) bad("Damaged project document (it ends inside an element).");
  return root;
}

// tracks -> clips -> sequences -> blocks
export function projectModel(root) {
  const proj = root.children.find((c) => c.tag === "project");
  if (!proj) bad("The project document has no <project> element.");
  const tracks = [];
  for (const t of proj.children.filter((c) => c.tag === "wavetrack")) {
    const fmt = Number(t.attrs.sampleformat),
      rate = Number(t.attrs.rate);
    if (!FORMATS[fmt]) bad(`Unsupported sample format in track "${t.attrs.name}".`);
    if (!(rate > 0 && rate <= 1536000)) bad(`Invalid sample rate in track "${t.attrs.name}".`);
    const clips = t.children
      .filter((c) => c.tag === "waveclip")
      .map((c) => {
        const clip = {
          name: String(c.attrs.name ?? ""),
          offset: Number(c.attrs.offset) || 0,
          trimLeft: num(c.attrs.trimLeft),
          trimRight: num(c.attrs.trimRight),
          error: null,
          sequences: [],
        };
        try {
          if (!(clip.trimLeft >= 0) || !(clip.trimRight >= 0)) bad("invalid trim values");
          clip.sequences = c.children
            .filter((s) => s.tag === "sequence")
            .map((s) => {
              const numSamples = Number(s.attrs.numsamples);
              if (!Number.isSafeInteger(numSamples) || numSamples < 0) bad("invalid sample count");
              return { numSamples, format: Number(s.attrs.sampleformat), blocks: blockList(s, numSamples) };
            });
          if (!clip.sequences.length) bad("no audio sequence");
        } catch (e) {
          if (!(e instanceof RescueError)) throw e;
          clip.error = `Damaged clip description (${e.message}).`;
        }
        return clip;
      });
    tracks.push({
      name: String(t.attrs.name ?? ""),
      channel: Number(t.attrs.channel) || 0,
      rate,
      format: fmt,
      clips,
    });
  }
  return { tracks };
}

const num = (v) => (v === undefined ? 0 : Number(v));
// Blocks must tile the sequence exactly: first starts at 0, each starts where the previous ended, the last ends at
// numsamples. Audacity 3 projects store no block length (it runs to the next block's start or to numsamples).
function blockList(s, total) {
  const raw = s.children.filter((b) => b.tag === "waveblock"),
    out = [];
  let pos = 0;
  for (let i = 0; i < raw.length; i++) {
    const a = raw[i].attrs,
      start = Number(a.start),
      id = Number(a.blockid);
    const end = i + 1 < raw.length ? Number(raw[i + 1].attrs.start) : total;
    const length = a.length !== undefined ? Number(a.length) : end - start;
    if (![start, length, id].every(Number.isSafeInteger) || length < 0) bad("invalid block values");
    if (start !== pos) bad(start > pos ? "gap between audio blocks" : "overlapping audio blocks");
    pos = start + length;
    out.push({ start, length, id });
  }
  if (pos !== total) bad("audio blocks do not add up to the sequence length");
  return out;
}

// ---------------------------------------------------------------- open project
export async function openProject(read, size, opts = {}) {
  const db = await openDatabase(read, size, opts);
  for (const t of ["sampleblocks"])
    if (!db.tables.has(t))
      bad(
        "This database has no audio table (sampleblocks); it is not an Audacity 3/4 project or the table is lost.",
      );
  const sources = [];
  for (const table of ["autosave", "project"]) {
    if (!db.tables.has(table)) continue;
    const errs = [];
    for await (const { rowid, values } of scanTable(db, db.tables.get(table), LIMITS.maxXml, (e) =>
      errs.push(e.message),
    )) {
      const [dict, doc] = pickDictDoc(values);
      if (dict && doc) sources.push({ table, rowid, dict, doc });
    }
    if (errs.length && !sources.some((s) => s.table === table)) sources.push({ table, error: errs[0] });
  }
  const out = { db, sources: [], blockCount: null };
  for (const s of sources) {
    if (s.error) {
      out.sources.push({ table: s.table, error: s.error });
      continue;
    }
    try {
      const buf = new Uint8Array(s.dict.length + s.doc.length);
      buf.set(s.dict);
      buf.set(s.doc, s.dict.length);
      if (buf.length > LIMITS.maxXml) bad("The project document is too large.");
      out.sources.push({ table: s.table, model: projectModel(parseBinaryXml(buf)) });
    } catch (e) {
      if (!(e instanceof RescueError)) throw e;
      out.sources.push({ table: s.table, error: e.message });
    }
  }
  return out;
}
// project/autosave rows are (id, [version,] dict, doc); take the two blob columns
function pickDictDoc(values) {
  const blobs = values.filter((v) => v instanceof Uint8Array);
  return blobs.length >= 2 ? blobs.slice(-2) : [];
}

export async function readBlock(db, id) {
  const row = await findRow(db, db.tables.get("sampleblocks"), id, LIMITS.maxBlockBytes);
  if (!row) return null;
  const [, format, , , , , , samples] = row;
  if (!(samples instanceof Uint8Array)) return null;
  return { format: Number(format), samples };
}

// One WAV per clip, like audacity-project-tools -extract_clips (track sample format, trims applied). A clip with one
// sequence gives a mono WAV identical to that tool; a clip with several sequences (channels) gives one interleaved
// multi-channel WAV instead of concatenating the channels.
export async function clipToWav(proj, track, clip, onWarn = () => {}) {
  if (clip.error) bad(clip.error);
  const f = FORMATS[track.format],
    chans = [];
  const first = Math.round(clip.trimLeft * track.rate),
    trimR = Math.round(clip.trimRight * track.rate);
  if (clip.sequences.length > LIMITS.maxChannels)
    bad(`This clip has ${clip.sequences.length} channels; this tool writes at most ${LIMITS.maxChannels}.`);
  const lens = clip.sequences.map((q) => q.numSamples - trimR - first);
  if (lens.some((x) => x < 0)) bad("The clip's trims are longer than its audio.");
  const longest = Math.max(...lens);
  if (longest * f.bytes * clip.sequences.length > LIMITS.maxClipBytes)
    bad(
      `This clip is longer than this tool writes into one WAV (${LIMITS.maxClipBytes / 1048576} MB); use “Save all audio as WAV”.`,
    );
  if (lens.some((x) => x !== longest))
    onWarn("The clip's channels have different lengths; the shorter ones are padded with silence.");
  for (const seq of clip.sequences) {
    const last = seq.numSamples - trimR;
    const parts = [];
    for (const blk of seq.blocks) {
      let s = blk.start,
        e = blk.start + blk.length;
      if (e <= first || s >= last) continue;
      s = Math.max(s, first);
      e = Math.min(e, last);
      const n = e - s;
      if (n <= 0) continue;
      if (blk.id < 0) {
        parts.push(new Uint8Array(n * f.bytes));
        continue;
      }
      let b = null;
      try {
        b = await readBlock(proj.db, blk.id);
      } catch (e) {
        if (!(e instanceof RescueError)) throw e;
        onWarn(`Block ${blk.id} could not be read (${e.message}); ${n} samples replaced by silence.`);
        parts.push(new Uint8Array(n * f.bytes));
        continue;
      }
      if (!b) {
        onWarn(`Block ${blk.id} is missing; ${n} samples replaced by silence.`);
        parts.push(new Uint8Array(n * f.bytes));
        continue;
      }
      if (!FORMATS[b.format]) {
        onWarn(`Block ${blk.id} has an unknown sample format; ${n} samples replaced by silence.`);
        parts.push(new Uint8Array(n * f.bytes));
        continue;
      }
      parts.push(convert(b, f, s - blk.start, n, onWarn, blk.id));
    }
    chans.push(parts);
  }
  if (chans.length === 1) return wav(chans[0], f, track.rate, 1);
  return wav([interleave(chans, f.bytes)], f, track.rate, chans.length);
}
function interleave(chans, bps) {
  const bufs = chans.map((ps) => {
    const len = ps.reduce((s, p) => s + p.length, 0),
      u = new Uint8Array(len);
    let o = 0;
    for (const p of ps) {
      u.set(p, o);
      o += p.length;
    }
    return u;
  });
  const frames = Math.max(...bufs.map((u) => u.length / bps)),
    out = new Uint8Array(frames * bps * bufs.length);
  for (let i = 0; i < frames; i++)
    for (let c = 0; c < bufs.length; c++)
      if ((i + 1) * bps <= bufs[c].length)
        out.set(bufs[c].subarray(i * bps, (i + 1) * bps), (i * bufs.length + c) * bps);
  return out;
}
function convert(block, f, from, n, onWarn, id) {
  const src = FORMATS[block.format],
    out = new Uint8Array(n * f.bytes);
  if (!src) bad("unknown sample format");
  const avail = Math.max(0, Math.min(n, Math.floor(block.samples.length / src.disk) - from));
  if (avail < n) onWarn(`Block ${id} is shorter than expected; ${n - avail} samples replaced by silence.`);
  const sd = new DataView(block.samples.buffer, block.samples.byteOffset, block.samples.length),
    od = new DataView(out.buffer);
  for (let i = 0; i < avail; i++) {
    const v = readSample(sd, src, (from + i) * src.disk);
    writeSample(od, f, i * f.bytes, v, src === f ? null : src);
  }
  return out;
}
function readSample(dv, f, o) {
  return f.wav === 3 ? dv.getFloat32(o, true) : f.bytes === 2 ? dv.getInt16(o, true) : dv.getInt32(o, true);
}
function writeSample(dv, f, o, v, from) {
  if (from) v = from.wav === 3 ? v : v / (from.bytes === 2 ? 32768 : 8388608); // to float scale when formats differ
  if (f.wav === 3) dv.setFloat32(o, from ? v : v, true);
  else {
    let x = from ? Math.round(Math.max(-1, Math.min(1, v)) * (f.bytes === 2 ? 32767 : 8388607)) : v;
    if (f.bytes === 2) dv.setInt16(o, x, true);
    else {
      x = x & 0xffffff;
      dv.setUint8(o, x & 255);
      dv.setUint8(o + 1, (x >> 8) & 255);
      dv.setUint8(o + 2, (x >> 16) & 255);
    }
  }
}
export function wav(parts, f, rate, channels) {
  const data = parts.reduce((s, p) => s + p.length, 0),
    pad = data % 2;
  if (36 + data + pad > 0xffffffff) bad("The audio is too long for one WAV file.");
  const h = new Uint8Array(44),
    dv = new DataView(h.buffer);
  h.set([82, 73, 70, 70], 0);
  dv.setUint32(4, 36 + data + pad, true);
  h.set([87, 65, 86, 69, 102, 109, 116, 32], 8);
  dv.setUint32(16, 16, true);
  dv.setUint16(20, f.wav, true);
  dv.setUint16(22, channels, true);
  dv.setUint32(24, rate, true);
  dv.setUint32(28, rate * channels * f.bytes, true);
  dv.setUint16(32, channels * f.bytes, true);
  dv.setUint16(34, f.bytes * 8, true);
  h.set([100, 97, 116, 97], 36);
  dv.setUint32(40, data, true);
  return pad ? [h, ...parts, new Uint8Array(1)] : [h, ...parts]; // RIFF chunks are padded to an even size
}
export function clipFileName(ti, track, ci, clip) {
  return `${ti}_${track.name}_${ci}_${clip.name}.wav`;
}

// Fallback when the project document is lost: every readable sample block in database block-id order (usually the
// order Audacity created them), like audacity-project-tools -extract_as_mono_track. This is a raw rescue: it can also
// contain audio the project no longer used (deleted or undo history) and does not apply edits. Damaged parts of the
// table and blocks in an unknown format are left out (not replaced by silence). Yields WAV files of at most maxBytes
// of audio each, one at a time.
export async function* rawBlocksToWavs(
  proj,
  { rate = 44100, maxBytes = LIMITS.maxClipBytes, onWarn = () => {} } = {},
) {
  if (!Number.isInteger(rate) || rate < 1000 || rate > 768000)
    bad("Choose a sample rate between 1000 and 768000 Hz.");
  const db = proj.db;
  let parts = [],
    bytes = 0,
    fmt = null,
    n = 0,
    skipped = 0;
  const flush = function* () {
    if (parts.length) {
      n++;
      const w = wav(parts, fmt, rate, 1);
      parts = [];
      bytes = 0;
      yield { index: n, format: fmt, parts: w };
    }
  };
  for await (const { values } of scanTable(
    db,
    db.tables.get("sampleblocks"),
    LIMITS.maxBlockBytes,
    () => skipped++,
  )) {
    const f = FORMATS[Number(values[1])],
      samples = values[7];
    if (!f || !(samples instanceof Uint8Array)) {
      skipped++;
      continue;
    }
    if (fmt === null) fmt = f;
    const count = Math.floor(samples.length / f.disk);
    const chunk = convert({ format: Number(values[1]), samples }, fmt, 0, count, () => {}, 0);
    if (bytes + chunk.length > maxBytes) yield* flush();
    parts.push(chunk);
    bytes += chunk.length;
  }
  yield* flush();
  if (skipped)
    onWarn(
      `${skipped} damaged or unreadable parts of the audio table were left out (not included in the WAV).`,
    );
}
