/**
 * update/quiet.js
 *
 * When may a Bridge whose program was replaced end, so the new build takes
 * over? Only at a quiet moment (host.js "Self-update"). The rule is here, on
 * its own, so a test can hold every part of it; host.js only gathers the facts.
 *
 * Not quiet while:
 *   - the updater itself is downloading or checking a build (ending then would
 *     throw that work away, and leave a half-written file behind);
 *   - an edit is waiting for the browser, or an HTTP request is being answered;
 *   - a host extension has work queued;
 *   - a request the leader relayed to this forwarder's browser has not been
 *     answered yet (its reply would be lost);
 *   - anything was asked of this process in the last `quietMs`.
 */
export function bridgeIsQuiet({
  updaterBusy = false,
  pendingEdits = 0,
  httpInFlight = 0,
  extPendingWork = false,
  relayExpiries = [],
  lastActivityAt = 0,
  now = Date.now(),
  quietMs,
}) {
  if (updaterBusy || pendingEdits > 0 || httpInFlight > 0 || extPendingWork) return false;
  for (const expiresAt of relayExpiries) if (expiresAt > now) return false;
  return now - lastActivityAt >= quietMs;
}
