// Docker build step: downloads the embedding model into MODEL_CACHE_DIR so the image needs no network.
// Uses warmBgeModel(), the same loaders runtime uses, so exactly the files runtime asks for get cached.
// Also a cheap offline proof: `docker run --network none ... node dist/embedding/prefetch.js`.
import { warmBgeModel } from "./bge.js";

const start = Date.now();
warmBgeModel().then(
  () => console.log(`[prefetch] embedding model ok in ${Date.now() - start} ms`),
  (err: unknown) => {
    console.error(`[prefetch] embedding model failed to load: ${err instanceof Error ? err.name : "unknown"}`);
    process.exit(1);
  },
);
