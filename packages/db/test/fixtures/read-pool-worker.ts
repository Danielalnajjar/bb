import { serveDbReadWorker } from "../../src/read-pool.js";
import { createReadPoolTestHandlers } from "./read-pool-handlers.js";

serveDbReadWorker(createReadPoolTestHandlers());
