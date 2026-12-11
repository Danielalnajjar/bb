import {
  publicApiRoutes,
  typedRoutes,
  type PublicApiSchema,
} from "@bb/server-contract";
import type { Hono } from "hono";
import { ApiError } from "../errors.js";
import {
  assertMachineTargetHost,
  isMachineRequest,
  type RequestAccessReader,
} from "../request-access.js";
import type { AppDeps } from "../types.js";

export function registerTerminalRoutes(app: Hono, deps: AppDeps): void {
  const { get, patch, post } = typedRoutes<PublicApiSchema>(app, {
    onValidationError: (msg) => new ApiError(400, "invalid_request", msg),
  });
  const routes = publicApiRoutes.terminals;

  const assertTerminalHostAllowed = (
    context: RequestAccessReader,
    terminalId: string,
  ): void => {
    if (!isMachineRequest(context)) return;
    const terminal = deps.terminalSessions.getTerminal({ terminalId });
    assertMachineTargetHost(context, deps.db, terminal.hostId);
  };

  get(routes.list, (context, query) => {
    if (isMachineRequest(context)) {
      assertMachineTargetHost(context, deps.db, query.hostId);
    }
    const sessions = deps.terminalSessions.listTerminals({ query });
    return context.json({ sessions });
  });

  post(routes.create, async (context, payload) => {
    if (isMachineRequest(context)) {
      assertMachineTargetHost(
        context,
        deps.db,
        payload.target.kind === "host_path" ? payload.target.hostId : undefined,
      );
    }
    const session = await deps.terminalSessions.createTerminal({ payload });
    return context.json(session, 201);
  });

  get(routes.get, (context) => {
    const terminalId = context.req.param("terminalId");
    assertTerminalHostAllowed(context, terminalId);
    const session = deps.terminalSessions.getTerminal({
      terminalId,
    });
    return context.json(session);
  });

  patch(routes.update, (context, payload) => {
    const terminalId = context.req.param("terminalId");
    assertTerminalHostAllowed(context, terminalId);
    const session = deps.terminalSessions.renameTerminal({
      payload,
      terminalId,
    });
    return context.json(session);
  });

  post(routes.restart, async (context) => {
    const terminalId = context.req.param("terminalId");
    assertTerminalHostAllowed(context, terminalId);
    const session = await deps.terminalSessions.restartTerminal({
      terminalId,
    });
    return context.json(session, 201);
  });

  post(routes.close, async (context, payload) => {
    const terminalId = context.req.param("terminalId");
    assertTerminalHostAllowed(context, terminalId);
    const session = await deps.terminalSessions.closeTerminal({
      payload,
      terminalId,
    });
    return context.json(session);
  });

  post(routes.input, (context, payload) => {
    const terminalId = context.req.param("terminalId");
    assertTerminalHostAllowed(context, terminalId);
    const session = deps.terminalSessions.sendTerminalInput({
      payload,
      terminalId,
    });
    return context.json(session);
  });

  post(routes.resize, (context, payload) => {
    const terminalId = context.req.param("terminalId");
    assertTerminalHostAllowed(context, terminalId);
    const session = deps.terminalSessions.resizeTerminal({
      payload,
      terminalId,
    });
    return context.json(session);
  });

  get(routes.output, async (context, query) => {
    const terminalId = context.req.param("terminalId");
    assertTerminalHostAllowed(context, terminalId);
    const output = await deps.terminalSessions.readTerminalOutput({
      query,
      terminalId,
    });
    return context.json(output);
  });
}
