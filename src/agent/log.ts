import type { LogEvent } from "../contracts.ts";

/** One JSON line per event, so a call can be followed by filtering on its callSid. */
export function writeLog(e: LogEvent): void {
  console.log(JSON.stringify(e));
}
