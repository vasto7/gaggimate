// Network helpers shared by the calibration I/O. Kept dependency-free (no lingui, no preact) so the
// retry behaviour can be unit-tested under bare Node — see test/fetchResilient.test.mjs.

import { NET_RETRIES, NET_RETRY_DELAY_MS } from './constants.js';

// A fetch that rides out transient network-level failures. A dropped connection makes fetch()
// *reject* (TypeError: "Failed to fetch") instead of returning a non-ok Response, so the status-based
// retries in the callers never see it — one hiccup during finalize would otherwise discard a run
// whose .slog is already saved on the device. This is common on a phone (Wi-Fi sleep/roam, mDNS, the
// tab backgrounding) and right after a long pump run (flash flush, watchdog/brownout reset). Retry the
// rejection a few times; any HTTP status is returned straight through for the caller to interpret.
// `fetchImpl` is injectable only so the test can supply a fake; callers use the global fetch.
export async function fetchResilient(
  url,
  opts,
  { retries = NET_RETRIES, delayMs = NET_RETRY_DELAY_MS, fetchImpl = fetch } = {},
) {
  let lastErr;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      return await fetchImpl(url, opts);
    } catch (e) {
      lastErr = e; // network-level failure (offline, reset, DNS/mDNS), not an HTTP error status
      if (attempt === retries) break;
      await new Promise(res => setTimeout(res, delayMs));
    }
  }
  throw lastErr;
}
