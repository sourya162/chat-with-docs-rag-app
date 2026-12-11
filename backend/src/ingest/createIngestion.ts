import { type IngestDeps, ingestDocument } from "./ingestDocument.js";
import { IngestionQueue } from "./queue.js";

/** The real queue: runs ingestDocument for each job, one at a time. */
export function createIngestionQueue(deps: IngestDeps): IngestionQueue {
  return new IngestionQueue(async (job) => {
    await ingestDocument(deps, job);
  });
}
