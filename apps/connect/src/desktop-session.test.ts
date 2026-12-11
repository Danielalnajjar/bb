import { eq } from "drizzle-orm";
import {
  type TestConnectDb,
  createTestConnectDb,
} from "@bb/connect-db-pg/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  machine,
  type ConnectDb,
  type MachineKind,
  server,
  session,
  sha256Hex,
  user,
} from "@bb/connect-db";

const holder = vi.hoisted(() => ({ db: null as ConnectDb | null }));

vi.mock("./connect-db.js", () => ({
  openGateDb: () => ({
    db: holder.db,
    close: async () => {},
  }),
}));

import {
  DESKTOP_SESSION_TTL_MS,
  createDesktopSessionCookie,
  issueDesktopSessionCookie,
  recordDesktopSessionUse,
  verifyDesktopSessionCookie,
  type DesktopSessionAccount,
} from "./desktop-session.js";
import {
  resolveAccount,
  resolveDesktopSessionAccount,
  revokeServerCredential,
} from "./servers.js";
import { SECURE_SESSION_COOKIE } from "./cloud-dev.js";
import worker from "./worker.js";

const SECRET = "test-secret";
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

let database: TestConnectDb;
let db: ConnectDb;

beforeEach(async () => {
  database = await createTestConnectDb();
  db = database.db;
  holder.db = db;
});

afterEach(async () => {
  holder.db = null;
  await database.close();
});

async function seedUser(id: string): Promise<void> {
  await db.insert(user).values({
    id,
    name: id,
    email: `${id}@example.com`,
    emailVerified: true,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  });
}

async function seedMachine(
  userId: string,
  kind: MachineKind | null = "desktop",
): Promise<DesktopSessionAccount & { credential: string }> {
  await seedUser(userId);
  const credential = `bbcm_${crypto.randomUUID()}`;
  const credentialHash = await sha256Hex(credential);
  await db.insert(machine).values({
    id: `machine-${userId}`,
    userId,
    kind,
    credentialHash,
    createdAt: new Date(0),
  });
  return { credential, userId, grant: { kind: "machine", credentialHash } };
}

async function signedSessionCookie(token: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(token),
  );
  return `${token}.${btoa(String.fromCharCode(...new Uint8Array(signature)))}`;
}

async function legacyDesktopCookie(
  userId: string,
  expiresAt: number,
): Promise<string> {
  const payload = Buffer.from(JSON.stringify({ expiresAt, userId })).toString(
    "base64url",
  );
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload),
  );
  return `${payload}.${Buffer.from(signature).toString("base64url")}`;
}

describe("recordDesktopSessionUse", () => {
  async function lastSeen(id: string): Promise<number | null> {
    const [row] = await db
      .select({ lastSeenAt: machine.lastSeenAt })
      .from(machine)
      .where(eq(machine.id, id));
    return row?.lastSeenAt?.getTime() ?? null;
  }

  it("records use for a machine grant at most once an hour", async () => {
    const account = await seedMachine("acct-use");
    const now = Date.now();

    await recordDesktopSessionUse(account.grant, db, now);
    expect(await lastSeen("machine-acct-use")).toBe(now);

    await recordDesktopSessionUse(account.grant, db, now + 30 * 60_000);
    expect(await lastSeen("machine-acct-use")).toBe(now);

    await recordDesktopSessionUse(account.grant, db, now + HOUR_MS + 1);
    expect(await lastSeen("machine-acct-use")).toBe(now + HOUR_MS + 1);
  });

  it("asks the gate to record a device's use once an hour, and again if the write never landed", async () => {
    const account = await seedMachine("acct-gate-use");
    const mintedAt = Date.now();
    const value = await createDesktopSessionCookie(
      account,
      SECRET,
      mintedAt + DESKTOP_SESSION_TTL_MS,
    );
    const unrecordedUse = async (at: number) =>
      (await verifyDesktopSessionCookie(value, SECRET, db, at))
        ?.unrecordedUse ?? null;

    expect(await unrecordedUse(mintedAt)).toEqual(account.grant);
    expect(await unrecordedUse(mintedAt + 1_000)).toBeNull();
    expect(await unrecordedUse(mintedAt + 61_000)).toEqual(account.grant);

    await recordDesktopSessionUse(account.grant, db, mintedAt + 61_000);
    expect(await unrecordedUse(mintedAt + 30 * 60_000)).toBeNull();
    expect(await unrecordedUse(mintedAt + HOUR_MS + 61_000)).toEqual(
      account.grant,
    );
  });

  it("ignores session grants and revoked machines", async () => {
    const account = await seedMachine("acct-revoked");
    await db
      .update(machine)
      .set({ revokedAt: new Date() })
      .where(eq(machine.id, "machine-acct-revoked"));

    await recordDesktopSessionUse(account.grant, db);
    await recordDesktopSessionUse({ kind: "session", sessionId: "ses-1" }, db);
    expect(await lastSeen("machine-acct-revoked")).toBeNull();
  });
});

describe("desktop session cookie", () => {
  it("lasts seven days and asks for a rolling refresh once a day old", async () => {
    const account = await seedMachine("acct-roll");
    const mintedAt = Date.now();
    const cookie = await issueDesktopSessionCookie(
      account,
      {
        baseDomain: "getbb.app",
        name: "__Secure-bb-connect.desktop_session",
        secret: SECRET,
      },
      mintedAt,
    );
    expect(cookie.expiresAt).toBe(mintedAt + 7 * DAY_MS);
    expect(cookie.domain).toBe(".getbb.app");

    await expect(
      verifyDesktopSessionCookie(cookie.value, SECRET, db, mintedAt + HOUR_MS),
    ).resolves.toMatchObject({ userId: "acct-roll", refreshGrant: null });
    await expect(
      verifyDesktopSessionCookie(
        cookie.value,
        SECRET,
        db,
        mintedAt + DAY_MS + 1,
      ),
    ).resolves.toMatchObject({
      userId: "acct-roll",
      refreshGrant: account.grant,
    });
    await expect(
      verifyDesktopSessionCookie(cookie.value, SECRET, db, cookie.expiresAt),
    ).resolves.toBeNull();
    await expect(
      verifyDesktopSessionCookie(
        `${cookie.value.slice(0, -1)}x`,
        SECRET,
        db,
        mintedAt,
      ),
    ).resolves.toBeNull();
  });

  it("rejects a machine-minted cookie once the machine is revoked and the cache lapses", async () => {
    const account = await seedMachine("acct-revoke");
    const mintedAt = Date.now();
    const value = await createDesktopSessionCookie(
      account,
      SECRET,
      mintedAt + DESKTOP_SESSION_TTL_MS,
    );
    await expect(
      verifyDesktopSessionCookie(value, SECRET, db, mintedAt),
    ).resolves.toMatchObject({ userId: "acct-revoke" });

    await db
      .update(machine)
      .set({ revokedAt: new Date(mintedAt) })
      .where(eq(machine.userId, "acct-revoke"));

    await expect(
      verifyDesktopSessionCookie(value, SECRET, db, mintedAt + 1_000),
    ).resolves.toMatchObject({ userId: "acct-revoke" });
    await expect(
      verifyDesktopSessionCookie(value, SECRET, db, mintedAt + 61_000),
    ).resolves.toBeNull();
  });

  it("stops a server-minted cookie immediately on disconnect and after a credential rotation", async () => {
    await seedUser("acct-server");
    const credential = "bbcred_server_cookie";
    await db.insert(server).values({
      id: "srv-cookie",
      userId: "acct-server",
      subdomain: "sawyer",
      credentialHash: await sha256Hex(credential),
      createdAt: new Date(0),
    });
    const account = await resolveAccount(
      new Request("https://sawyer.getbb.app/api/connect/desktop-session", {
        headers: { "x-bb-connect-machine": credential },
      }),
      SECRET,
      db,
      SECURE_SESSION_COOKIE,
    );
    expect(account?.grant.kind).toBe("server");
    const mintedAt = Date.now();
    const value = await createDesktopSessionCookie(
      account!,
      SECRET,
      mintedAt + DESKTOP_SESSION_TTL_MS,
    );
    await expect(
      verifyDesktopSessionCookie(value, SECRET, db, mintedAt),
    ).resolves.toMatchObject({ userId: "acct-server" });

    await revokeServerCredential(credential, db);
    await expect(
      verifyDesktopSessionCookie(value, SECRET, db, mintedAt + 1_000),
    ).resolves.toBeNull();

    await db
      .update(server)
      .set({
        credentialHash: await sha256Hex("bbcred_rotated"),
        revokedAt: null,
      })
      .where(eq(server.id, "srv-cookie"));
    await expect(
      verifyDesktopSessionCookie(value, SECRET, db, mintedAt + 60_000),
    ).resolves.toBeNull();
  });

  it("rejects a browser-session-minted cookie once that session is signed out", async () => {
    await seedUser("acct-browser");
    const token = `sess_${crypto.randomUUID()}`;
    await db.insert(session).values({
      id: "sess-browser",
      token,
      expiresAt: new Date(Date.now() + DESKTOP_SESSION_TTL_MS),
      userId: "acct-browser",
      createdAt: new Date(0),
      updatedAt: new Date(0),
    });
    const account = await resolveAccount(
      new Request("https://sawyer.getbb.app/api/connect/desktop-session", {
        headers: {
          cookie: `${SECURE_SESSION_COOKIE}=${await signedSessionCookie(token)}`,
        },
      }),
      SECRET,
      db,
      SECURE_SESSION_COOKIE,
    );
    const mintedAt = Date.now();
    const value = await createDesktopSessionCookie(
      account!,
      SECRET,
      mintedAt + DESKTOP_SESSION_TTL_MS,
    );
    await expect(
      verifyDesktopSessionCookie(value, SECRET, db, mintedAt),
    ).resolves.toMatchObject({ userId: "acct-browser" });

    await db.delete(session).where(eq(session.id, "sess-browser"));
    await expect(
      verifyDesktopSessionCookie(value, SECRET, db, mintedAt + 61_000),
    ).resolves.toBeNull();
  });

  it("keeps an already-issued one-hour cookie working until it expires", async () => {
    const issuedAt = Date.now();
    const legacy = await legacyDesktopCookie("acct-legacy", issuedAt + HOUR_MS);
    await expect(
      verifyDesktopSessionCookie(legacy, SECRET, db, issuedAt + 30 * 60_000),
    ).resolves.toEqual({
      userId: "acct-legacy",
      refreshGrant: null,
      unrecordedUse: null,
    });
    await expect(
      verifyDesktopSessionCookie(legacy, SECRET, db, issuedAt + HOUR_MS),
    ).resolves.toBeNull();

    const overlong = await legacyDesktopCookie(
      "acct-legacy",
      issuedAt + 7 * DAY_MS,
    );
    await expect(
      verifyDesktopSessionCookie(overlong, SECRET, db, issuedAt),
    ).resolves.toBeNull();
  });

  it.each(["desktop", "mobile"] as const)(
    "allows %s machines to resolve desktop session accounts and verify cookies",
    async (kind) => {
      const account = await seedMachine(`acct-${kind}`, kind);
      const resolved = await resolveDesktopSessionAccount(
        new Request("https://sawyer.getbb.app/api/connect/desktop-session", {
          method: "POST",
          headers: { "x-bb-connect-machine": account.credential },
        }),
        SECRET,
        db,
        SECURE_SESSION_COOKIE,
      );
      expect(resolved).toEqual({
        ok: true,
        account: { userId: account.userId, grant: account.grant },
      });

      const mintedAt = Date.now();
      const value = await createDesktopSessionCookie(
        account,
        SECRET,
        mintedAt + DESKTOP_SESSION_TTL_MS,
      );
      await expect(
        verifyDesktopSessionCookie(value, SECRET, db, mintedAt),
      ).resolves.toMatchObject({ userId: account.userId });
    },
  );

  it.each(["host", null] as const)(
    "rejects %s machines from minting or verifying desktop session cookies",
    async (kind) => {
      const account = await seedMachine(`acct-${kind ?? "null"}`, kind);
      const resolved = await resolveDesktopSessionAccount(
        new Request("https://sawyer.getbb.app/api/connect/desktop-session", {
          method: "POST",
          headers: { "x-bb-connect-machine": account.credential },
        }),
        SECRET,
        db,
        SECURE_SESSION_COOKIE,
      );
      expect(resolved).toEqual({
        ok: false,
        status: 403,
        error: "forbidden",
      });

      const mintedAt = Date.now();
      const preExistingCookie = await createDesktopSessionCookie(
        account,
        SECRET,
        mintedAt + DESKTOP_SESSION_TTL_MS,
      );
      await expect(
        verifyDesktopSessionCookie(preExistingCookie, SECRET, db, mintedAt),
      ).resolves.toBeNull();
    },
  );

  it("blocks host privilege escalation through worker.fetch while keeping interactive desktop/mobile and GET /api/connect/servers working", async () => {
    await seedUser("acct-e2e");
    await db.insert(server).values({
      id: "srv-verifybox",
      userId: "acct-e2e",
      name: "verifybox",
      subdomain: "verifybox",
      credentialHash: await sha256Hex("bbcred_verifybox"),
      lastSeenAt: new Date(),
      createdAt: new Date(0),
    });

    const hostCredential = `bbcm_${crypto.randomUUID()}`;
    const hostHash = await sha256Hex(hostCredential);
    const desktopCredential = `bbcm_${crypto.randomUUID()}`;
    const mobileCredential = `bbcm_${crypto.randomUUID()}`;
    const nullCredential = `bbcm_${crypto.randomUUID()}`;

    await db.insert(machine).values([
      {
        id: "machine-e2e-host",
        userId: "acct-e2e",
        kind: "host",
        credentialHash: hostHash,
        createdAt: new Date(0),
      },
      {
        id: "machine-e2e-desktop",
        userId: "acct-e2e",
        kind: "desktop",
        credentialHash: await sha256Hex(desktopCredential),
        createdAt: new Date(0),
      },
      {
        id: "machine-e2e-mobile",
        userId: "acct-e2e",
        kind: "mobile",
        credentialHash: await sha256Hex(mobileCredential),
        createdAt: new Date(0),
      },
      {
        id: "machine-e2e-null",
        userId: "acct-e2e",
        kind: null,
        credentialHash: await sha256Hex(nullCredential),
        createdAt: new Date(0),
      },
    ]);

    const captured: Request[] = [];
    const env = {
      TUNNEL_DO: {
        idFromName: (name: string) => ({ name }),
        get: () => ({
          fetch: (req: Request) => {
            if (new URL(req.url).pathname === "/__control/status") {
              return Promise.resolve(Response.json({ connected: true }));
            }
            captured.push(req);
            return Promise.resolve(new Response("origin"));
          },
        }),
      },
      HYPERDRIVE: {} as Hyperdrive,
      BASE_DOMAIN: "getbb.app",
      BETTER_AUTH_SECRET: SECRET,
      GATE_EVENTS: { writeDataPoint: vi.fn() },
    };
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const baselineRes = await worker.fetch(
      new Request("https://verifybox.getbb.app/api/v1/hosts/join-codes", {
        method: "POST",
        headers: {
          host: "verifybox.getbb.app",
          "x-bb-connect-machine": hostCredential,
        },
      }),
      env as never,
      ctx,
    );
    expect(baselineRes.status).toBe(403);

    const hostMintRes = await worker.fetch(
      new Request("https://verifybox.getbb.app/api/connect/desktop-session", {
        method: "POST",
        headers: {
          host: "verifybox.getbb.app",
          "x-bb-connect-machine": hostCredential,
        },
      }),
      env as never,
      ctx,
    );
    expect(hostMintRes.status).toBe(403);

    const nullMintRes = await worker.fetch(
      new Request("https://verifybox.getbb.app/api/connect/desktop-session", {
        method: "POST",
        headers: {
          host: "verifybox.getbb.app",
          "x-bb-connect-machine": nullCredential,
        },
      }),
      env as never,
      ctx,
    );
    expect(nullMintRes.status).toBe(403);

    const preExistingHostCookie = await createDesktopSessionCookie(
      {
        userId: "acct-e2e",
        grant: { kind: "machine", credentialHash: hostHash },
      },
      SECRET,
      Date.now() + DESKTOP_SESSION_TTL_MS,
    );
    const replayRes = await worker.fetch(
      new Request("https://verifybox.getbb.app/api/v1/hosts/join-codes", {
        method: "POST",
        headers: {
          host: "verifybox.getbb.app",
          cookie: `__Secure-bb-connect.desktop_session=${preExistingHostCookie}`,
        },
      }),
      env as never,
      ctx,
    );
    expect(replayRes.status).toBe(401);
    expect(captured).toHaveLength(0);

    for (const interactiveCredential of [desktopCredential, mobileCredential]) {
      const mintRes = await worker.fetch(
        new Request("https://verifybox.getbb.app/api/connect/desktop-session", {
          method: "POST",
          headers: {
            host: "verifybox.getbb.app",
            "x-bb-connect-machine": interactiveCredential,
          },
        }),
        env as never,
        ctx,
      );
      expect(mintRes.status).toBe(200);
    }

    const listServersRes = await worker.fetch(
      new Request("https://verifybox.getbb.app/api/connect/servers", {
        method: "GET",
        headers: {
          host: "verifybox.getbb.app",
          "x-bb-connect-machine": hostCredential,
        },
      }),
      env as never,
      ctx,
    );
    expect(listServersRes.status).toBe(200);
  });
});
