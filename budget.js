// Memory budget for WAV data held by the page: Blobs of downloads in flight plus one prepared raw part.
// Pure logic (no DOM) so it can be tested; app.js keeps the state and calls these.
export function blobFits(state, size, { fromPrepared = false, limit }) {
  const held = state.outstanding + (fromPrepared ? 0 : state.prepared); // a prepared part's bytes become the new Blob
  return held === 0 || held + size <= limit;
}
export function buildFits(state, next, limit) {
  return state.outstanding + state.prepared === 0 || state.outstanding + state.prepared + next <= limit;
}
// What a request to build a new WAV should do: "ok" build now; "wait" only in-flight downloads are in the way (they
// are released by a timer, so waiting always ends); "refuse" a prepared raw part is in the way — waiting could never
// end because that part is only released by the user's own click, so the request must be refused at once.
export function buildDecision(state, next, limit) {
  if (buildFits(state, next, limit)) return "ok";
  if (state.prepared > 0 && !buildFits({ outstanding: 0, prepared: state.prepared }, next, limit))
    return "refuse"; // would not fit even after every in-flight Blob is released
  return "wait";
}
