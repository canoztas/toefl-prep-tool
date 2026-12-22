import { localEngineReady } from "./localEngine.js";

// Whether the local speech engine is installed, checked by starting it once (it loads no model for
// the check). The answer is kept, because the check takes a second or two and setup status is read
// on every page; it is refreshed at boot, on a recheck and whenever the settings are saved.

let ready = false;
let inFlight: Promise<boolean> | undefined;

export function localSpeechEngineReady(): boolean {
  return ready;
}

export function refreshLocalSpeechEngine(check: typeof localEngineReady = localEngineReady): Promise<boolean> {
  inFlight ??= check()
    .then((result) => result.ready, () => false)
    .then((value) => {
      ready = value;
      return value;
    })
    .finally(() => {
      inFlight = undefined;
    });
  return inFlight;
}
