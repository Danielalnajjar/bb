import { serveDbReadWorker } from "../../src/read-pool.js";
import { createReadPoolTestHandlers } from "./read-pool-handlers.js";

Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3_000);
serveDbReadWorker(createReadPoolTestHandlers);
