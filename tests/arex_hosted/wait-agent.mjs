// OTA's HTTP endpoint can open before the Java agent announces its clients.
import { setTimeout as delay } from "node:timers/promises";
import { inject } from "@softprobe/injection";
import { ALL_TARGETS } from "./src/targets.ts";

for (;;) {
  let probe;
  try {
    probe = await inject.start({
      baseURL: process.env.OTA_BASE_URL,
      targets: ALL_TARGETS,
      handle() { throw new Error("Unexpected call during agent readiness check"); },
    });
  } catch (error) {
    if (error.code !== "OWNER_UNREACHABLE" || error.path !== "payload") throw error;
    await delay(250);
    continue;
  }
  await probe.stop();
  console.log("Java agent accepted registration for all classic targets");
  break;
}
