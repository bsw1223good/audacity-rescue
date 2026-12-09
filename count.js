// Optional aggregate usage counters via hits.sh (https://github.com/silentsoft/hits).
// Off unless the visitor ticks "Allow usage statistics". Only a fixed counter name is requested —
// never file contents, filenames, pasted text or results. Never sent on localhost or with ?selftest.
const BASE = "https://hits.sh/bsw1223good.github.io/";
const KEY = "usage-stats-allowed";
const skip =
  /^(localhost|127\.|\[::1\])/.test(location.hostname) ||
  new URLSearchParams(location.search).has("selftest");
let allowed = false;
const read = () => {
  try {
    allowed = localStorage.getItem(KEY) === "1";
  } catch {}
  return allowed;
};
read();
const listeners = [];
// keep every open tab in sync when the choice changes in another tab
try {
  window.addEventListener("storage", (e) => {
    if (e.key === KEY || e.key === null) {
      read();
      listeners.forEach((f) => f(allowed));
    }
  });
} catch {}
export const onStatsChange = (f) => listeners.push(f);
const sent = new Set();
export const statsAllowed = () => read();
export function setStatsAllowed(v) {
  allowed = !!v;
  try {
    if (allowed) localStorage.setItem(KEY, "1");
    else localStorage.removeItem(KEY);
  } catch {}
}
export function count(tool, event) {
  if (skip || !read()) return; // re-read every time: consent may have changed in another tab
  const key = `${tool}-${event}`;
  if (sent.has(key)) return; // once per page load
  sent.add(key);
  try {
    const img = new Image();
    img.referrerPolicy = "no-referrer";
    img.src = BASE + key + ".svg?t=" + Date.now();
  } catch {}
}
