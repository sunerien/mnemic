// Strip the fragment before Vue Router snapshots the initial location.
export const localMode =
  import.meta.env.VITE_LOCAL_SETUP === "1" &&
  globalThis.location.origin === "http://127.0.0.1:5173";
let ticket = localMode ? /^#setup=([a-f0-9]{64})$/.exec(globalThis.location.hash)?.[1] : undefined;
if (ticket)
  globalThis.history.replaceState(globalThis.history.state, "", globalThis.location.pathname);
export function takeTicket() {
  const value = ticket;
  ticket = undefined;
  return value;
}
