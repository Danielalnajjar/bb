import {
  DbReadPoolUnavailableError,
  DbReadTaskError,
  type DbReadRunOptions,
} from "@bb/db";
import { z } from "zod";
import { ApiError } from "../../errors.js";
import type { AppDeps } from "../../types.js";

const READ_TASK_API_ERROR_STATUSES = [
  400, 401, 403, 404, 409, 410, 413, 422, 429, 500, 502, 503,
] as const;

const apiErrorBodySchema = z.object({
  code: z.string(),
  details: z.unknown().optional(),
  message: z.string(),
  retryable: z.boolean().optional(),
});

function toApiError(error: unknown): unknown {
  if (error instanceof DbReadPoolUnavailableError) {
    return new ApiError(503, "thread_read_unavailable", error.message, {
      retryable: true,
    });
  }
  if (!(error instanceof DbReadTaskError)) {
    return error;
  }
  const status = READ_TASK_API_ERROR_STATUSES.find(
    (candidate) => candidate === error.status,
  );
  const body = apiErrorBodySchema.safeParse(error.body);
  if (status === undefined || !body.success) {
    return error;
  }
  return new ApiError(status, body.data.code, body.data.message, {
    ...(body.data.details === undefined ? {} : { details: body.data.details }),
    ...(body.data.retryable === undefined
      ? {}
      : { retryable: body.data.retryable }),
  });
}

export async function runThreadRead(
  deps: Pick<AppDeps, "readPool">,
  task: string,
  args: unknown,
  options: DbReadRunOptions,
): Promise<string> {
  try {
    return await deps.readPool.run(task, args, options);
  } catch (error) {
    throw toApiError(error);
  }
}
