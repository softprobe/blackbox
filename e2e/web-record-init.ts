import {
  RecordSdk,
  type WebRecordController,
  type WebRecordInitOptions,
} from "@softprobe/web-record";

declare const softprobeOptions: WebRecordInitOptions;

declare global {
  interface Window {
    __softprobeSession?: WebRecordController;
    __softprobeCaptureStatus?: string;
  }
}

function start() {
  window.__softprobeSession = RecordSdk.init({
    ...softprobeOptions,
    onUploadStatus(status) {
      window.__softprobeCaptureStatus = status;
    },
  });
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", start, { once: true });
} else {
  start();
}
