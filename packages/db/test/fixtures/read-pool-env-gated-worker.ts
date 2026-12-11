import { serveDbReadWorker } from "../../src/read-pool.js";
import { createReadPoolTestHandlers } from "./read-pool-handlers.js";

if (process.env.BB_READ_POOL_TEST_FAIL_START === "1") {
  throw new Error("read worker failed to load");
}
serveDbReadWorker(createReadPoolTestHandlers);
