import { serveDbReadWorker } from "@bb/db";
import { createThreadReadHandlers } from "./services/threads/thread-read-tasks.js";

serveDbReadWorker(createThreadReadHandlers());
