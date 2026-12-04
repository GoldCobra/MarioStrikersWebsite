// The WHR computation off the API's event loop (docs/adr/0020): the runner starts this file as a worker thread for each
// game it recalculates and sends it the game's matches; the worker answers with computeWholeHistoryRatings' result (its
// Map survives the structured clone) and is ended.

import { parentPort } from "node:worker_threads";
import { computeWholeHistoryRatings, type WhrMatch, type WhrOptions, type WhrResult } from "./math.ts";

export interface WhrJob {
  readonly matches: readonly WhrMatch[];
  readonly options?: WhrOptions;
}

export type WhrAnswer =
  { readonly ok: true; readonly result: WhrResult } | { readonly ok: false; readonly error: string };

parentPort?.once("message", (job: WhrJob) => {
  let answer: WhrAnswer;
  try {
    answer = { ok: true, result: computeWholeHistoryRatings(job.matches, job.options) };
  } catch (error) {
    answer = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  parentPort?.postMessage(answer);
});
