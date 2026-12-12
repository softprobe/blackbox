import {
  RecordSdk,
  type WebRecordController,
  type WebRecordInitOptions,
} from "@softprobe/web-record";

declare const softprobeOptions: WebRecordInitOptions;

declare global {
  interface Window {
    __softprobeSession?: WebRecordController;
  }
}

function start() {
  window.__softprobeSession = RecordSdk.init(softprobeOptions);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start, { once: true });
} else {
  start();
}
