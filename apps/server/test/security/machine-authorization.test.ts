import { setExperiments, setRequireSignIn } from "@bb/db";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApp } from "../../src/server.js";
import { seedPrimaryHost } from "../helpers/seed.js";
import {
  createTestAppHarness,
  localAuthorization,
  startTestServer,
  type RunningTestServer,
  type TestAppHarness,
} from "../helpers/test-app.js";

const LAN_PEER = "192.168.1.25";

interface EnrolledHost {
  hostId: string;
  hostKey: string;
}

interface MachineHarness {
  harness: TestAppHarness;
  app: ReturnType<typeof createApp>["app"];
  ownerAuthorization: string;
  primary: EnrolledHost;
  secondary: EnrolledHost;
  secondaryConnectMachineId: string;
  cleanup(): Promise<void>;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

function send(
  app: ReturnType<typeof createApp>["app"],
  path: string,
  args: {
    peer?: string;
    host?: string;
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  } = {},
): Promise<Response> {
  const peer = args.peer ?? LAN_PEER;
  const host = args.host ?? `${peer}:3334`;
  const headers = new Headers(args.headers);
  headers.set("host", host);
  if (args.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return Promise.resolve(
    app.fetch(
      new Request(`http://${host}${path}`, {
        method: args.method ?? "GET",
        headers,
        ...(args.body === undefined ? {} : { body: JSON.stringify(args.body) }),
      }),
      { incoming: { socket: { remoteAddress: peer } } },
    ),
  );
}

async function enrollHost(args: {
  app: ReturnType<typeof createApp>["app"];
  ownerAuthorization: string;
  hostName: string;
  connectMachineId?: string;
  tunnelMarker?: string;
}): Promise<EnrolledHost> {
  const joinCodeResponse = await send(args.app, "/api/v1/hosts/join-codes", {
    peer: "127.0.0.1",
    host: "127.0.0.1:3334",
    method: "POST",
    headers: { authorization: args.ownerAuthorization },
    body: {},
  });
  expect(joinCodeResponse.status).toBe(201);
  const { joinCode, hostId } = (await joinCodeResponse.json()) as {
    joinCode: string;
    hostId: string;
  };

  const enrollHeaders: Record<string, string> = {
    authorization: `Bearer ${joinCode}`,
  };
  if (args.connectMachineId !== undefined && args.tunnelMarker !== undefined) {
    enrollHeaders["x-bb-gate-auth"] = "machine";
    enrollHeaders["x-bb-gate-machine-id"] = args.connectMachineId;
    enrollHeaders["x-bb-tunnel-marker"] = args.tunnelMarker;
  }

  const enrollResponse = await send(args.app, "/internal/hosts/enroll", {
    peer: "127.0.0.1",
    host: "127.0.0.1:3334",
    method: "POST",
    headers: enrollHeaders,
    body: { hostId, hostName: args.hostName },
  });
  expect(enrollResponse.status).toBe(201);
  const { hostKey } = (await enrollResponse.json()) as { hostKey: string };
  return { hostId, hostKey };
}

async function createMachineHarness(): Promise<MachineHarness> {
  const harness = await createTestAppHarness();
  setExperiments(harness.deps.db, { serverRoutes: true });
  setRequireSignIn(harness.deps.db, true);
  const { app } = createApp(harness.deps);
  const ownerAuthorization = await localAuthorization(harness.config.dataDir);

  const primary = await enrollHost({
    app,
    ownerAuthorization,
    hostName: "Primary Host",
  });
  seedPrimaryHost(harness.deps, primary.hostId);

  const secondaryConnectMachineId = "connect-machine-secondary";
  const secondary = await enrollHost({
    app,
    ownerAuthorization,
    hostName: "Secondary Host",
    connectMachineId: secondaryConnectMachineId,
    tunnelMarker: harness.deps.access.tunnelMarker,
  });

  const result: MachineHarness = {
    harness,
    app,
    ownerAuthorization,
    primary,
    secondary,
    secondaryConnectMachineId,
    cleanup: () => harness.cleanup(),
  };
  cleanups.push(result.cleanup);
  return result;
}

function connectMachineHeaders(
  target: MachineHarness,
  machineId?: string,
): Record<string, string> {
  return {
    "x-bb-tunnel-marker": target.harness.deps.access.tunnelMarker,
    "x-bb-gate-auth": "machine",
    ...(machineId === undefined ? {} : { "x-bb-gate-machine-id": machineId }),
  };
}

describe("machine default-deny authorization and host scoping", () => {
  it.each([
    {
      label: "secondary daemon host key (bbdh_...)",
      headers: (target: MachineHarness) => ({
        authorization: `Bearer ${target.secondary.hostKey}`,
      }),
    },
    {
      label: "connect machine header (mapped machine id)",
      headers: (target: MachineHarness) =>
        connectMachineHeaders(target, target.secondaryConnectMachineId),
    },
    {
      label: "connect machine header (null machine id)",
      headers: (target: MachineHarness) => connectMachineHeaders(target),
    },
  ])(
    "returns HTTP 403 for $label on server-admin and cross-host routes",
    async ({ headers }) => {
      const target = await createMachineHarness();
      const machineHeaders = headers(target);

      const cases: Array<{
        name: string;
        method: string;
        path: string;
        body?: unknown;
      }> = [
        {
          name: "POST /api/v1/files/read (primary host)",
          method: "POST",
          path: "/api/v1/files/read",
          body: { hostId: target.primary.hostId, path: "/tmp/canary.txt" },
        },
        {
          name: "POST /api/v1/files/read (omitted hostId)",
          method: "POST",
          path: "/api/v1/files/read",
          body: { path: "/tmp/canary.txt" },
        },
        {
          name: "POST /api/v1/files/previews (primary host)",
          method: "POST",
          path: "/api/v1/files/previews",
          body: { hostId: target.primary.hostId, rootPath: "/tmp/canary" },
        },
        {
          name: "GET /api/v1/hosts/:primaryId/directory",
          method: "GET",
          path: `/api/v1/hosts/${target.primary.hostId}/directory`,
        },
        {
          name: "POST /api/v1/terminals",
          method: "POST",
          path: "/api/v1/terminals",
          body: {
            target: {
              kind: "host_path",
              hostId: target.primary.hostId,
              cwd: "/tmp",
            },
          },
        },
        {
          name: "PUT /api/v1/plugins/safe-mode",
          method: "PUT",
          path: "/api/v1/plugins/safe-mode",
          body: { enabled: true },
        },
        {
          name: "POST /api/v1/plugins/install",
          method: "POST",
          path: "/api/v1/plugins/install",
          body: { source: "path:/tmp/evil-plugin" },
        },
        {
          name: "POST /api/v1/plugins/:id/token",
          method: "POST",
          path: "/api/v1/plugins/connect/token",
          body: {},
        },
        {
          name: "POST /api/v1/plugin-catalog/install",
          method: "POST",
          path: "/api/v1/plugin-catalog/install",
          body: { entryId: "example-plugin" },
        },
        {
          name: "POST /api/v1/skills-registry/install",
          method: "POST",
          path: "/api/v1/skills-registry/install",
          body: { registrySkillId: "example/skill" },
        },
        {
          name: "POST /api/v1/desktop-browsers/import-cookies",
          method: "POST",
          path: "/api/v1/desktop-browsers/import-cookies",
          body: {
            hostId: target.primary.hostId,
            browser: "chrome",
            profile: "Default",
          },
        },
        {
          name: "POST /api/v1/access/pairings (control)",
          method: "POST",
          path: "/api/v1/access/pairings",
          body: {},
        },
        {
          name: "POST /api/v1/hosts/join-codes (control)",
          method: "POST",
          path: "/api/v1/hosts/join-codes",
          body: {},
        },
      ];

      for (const testCase of cases) {
        const response = await send(target.app, testCase.path, {
          method: testCase.method,
          headers: machineHeaders,
          body: testCase.body,
        });
        expect(response.status, testCase.name).toBe(403);
      }
    },
  );

  it("allows read-only discovery and self-host-scoped routes for enrolled machines, while failing closed when connectMachineId is null", async () => {
    const target = await createMachineHarness();
    const hostKeyHeaders = {
      authorization: `Bearer ${target.secondary.hostKey}`,
    };
    const mappedConnectHeaders = connectMachineHeaders(
      target,
      target.secondaryConnectMachineId,
    );
    const nullConnectHeaders = connectMachineHeaders(target);

    for (const headers of [hostKeyHeaders, mappedConnectHeaders]) {
      expect(
        (await send(target.app, "/api/v1/projects", { headers })).status,
      ).toBe(200);
      expect(
        (await send(target.app, "/api/v1/hosts", { headers })).status,
      ).toBe(200);

      const ownRead = await send(target.app, "/api/v1/files/read", {
        method: "POST",
        headers,
        body: { hostId: target.secondary.hostId, path: "/tmp/own.txt" },
      });
      expect(ownRead.status).toBe(502);

      const ownDirectory = await send(
        target.app,
        `/api/v1/hosts/${target.secondary.hostId}/directory`,
        { headers },
      );
      expect(ownDirectory.status).toBe(502);
    }

    const nullRead = await send(target.app, "/api/v1/files/read", {
      method: "POST",
      headers: nullConnectHeaders,
      body: { hostId: target.secondary.hostId, path: "/tmp/own.txt" },
    });
    expect(nullRead.status).toBe(403);

    const nullDirectory = await send(
      target.app,
      `/api/v1/hosts/${target.secondary.hostId}/directory`,
      { headers: nullConnectHeaders },
    );
    expect(nullDirectory.status).toBe(403);
  });

  it("preserves owner access via local token and connect session header", async () => {
    const target = await createMachineHarness();
    const ownerSets: Record<string, string>[] = [
      { authorization: target.ownerAuthorization },
      {
        "x-bb-tunnel-marker": target.harness.deps.access.tunnelMarker,
        "x-bb-gate-auth": "session",
      },
    ];

    for (const headers of ownerSets) {
      const safeMode = await send(target.app, "/api/v1/plugins/safe-mode", {
        peer: "127.0.0.1",
        host: "127.0.0.1:3334",
        method: "PUT",
        headers,
        body: { enabled: false },
      });
      expect(safeMode.status).toBe(200);

      const preview = await send(target.app, "/api/v1/files/previews", {
        peer: "127.0.0.1",
        host: "127.0.0.1:3334",
        method: "POST",
        headers,
        body: { hostId: target.primary.hostId, rootPath: "/tmp/canary" },
      });
      expect(preview.status).toBe(200);
    }
  });
});

describe("machine WebSocket upgrade authorization", () => {
  let server: RunningTestServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("rejects machine credentials with HTTP 403 on /ws and /ws/terminals/:terminalId", async () => {
    server = await startTestServer();
    setExperiments(server.db, { serverRoutes: true });
    setRequireSignIn(server.db, true);

    const joinRes = await fetch(`${server.baseUrl}/api/v1/hosts/join-codes`, {
      method: "POST",
      headers: {
        authorization: server.localAuthorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({}),
    });
    expect(joinRes.status).toBe(201);
    const { joinCode, hostId } = (await joinRes.json()) as {
      joinCode: string;
      hostId: string;
    };
    const enrollRes = await fetch(`${server.baseUrl}/internal/hosts/enroll`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${joinCode}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ hostId, hostName: "Secondary WS Host" }),
    });
    expect(enrollRes.status).toBe(201);
    const { hostKey } = (await enrollRes.json()) as { hostKey: string };

    const port = new URL(server.baseUrl).port;
    const machineHeaderSets: Record<string, string>[] = [
      {
        authorization: `Bearer ${hostKey}`,
        "x-forwarded-for": LAN_PEER,
      },
      {
        "x-bb-tunnel-marker": server.deps.access.tunnelMarker,
        "x-bb-gate-auth": "machine",
        "x-bb-gate-machine-id": "connect-ws-machine",
      },
    ];

    for (const headers of machineHeaderSets) {
      for (const wsPath of ["/ws", "/ws/terminals/term-1"]) {
        const socket = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`, {
          headers,
        });
        const status = await new Promise<number>((resolve) =>
          socket.once("unexpected-response", (_request, response) =>
            resolve(response.statusCode ?? 0),
          ),
        );
        expect(status, wsPath).toBe(403);
      }
    }
  });
});
