import { createServer, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
  PI_BRIDGE_ARGS_ENV,
  PI_BRIDGE_COMMAND_ENV,
  PiRpcChild,
} from "./rpc-child.js";

function deferred<T>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolvePromise: ((value: T) => void) | undefined;
  const promise = new Promise<T>((resolve) => {
    resolvePromise = resolve;
  });
  return {
    promise,
    resolve(value) {
      resolvePromise?.(value);
    },
  };
}

describe("PiRpcChild process group teardown", () => {
  it("terminates grandchild sleepers in the provider process group on kill()", async ({
    skip,
  }) => {
    skip(process.platform === "win32", "POSIX process group test");
    const connected = deferred<Socket>();
    const grandchildClosed = deferred<void>();
    const server = createServer((socket) => {
      connected.resolve(socket);
      socket.once("close", () => grandchildClosed.resolve());
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Expected TCP server address");
    }

    const grandchildScript = [
      'const net = require("node:net");',
      `const sock = net.connect(${address.port}, "127.0.0.1");`,
      "setInterval(() => {}, 1000);",
    ].join("");
    const childScript = [
      'const { spawn } = require("node:child_process");',
      `spawn(process.execPath, ["-e", ${JSON.stringify(grandchildScript)}], { stdio: "ignore" });`,
      'process.on("SIGTERM", () => process.exit(0));',
      "setInterval(() => {}, 1000);",
    ].join("");

    const rpcChild = new PiRpcChild({
      cwd: process.cwd(),
      env: {
        ...process.env,
        [PI_BRIDGE_COMMAND_ENV]: process.execPath,
        [PI_BRIDGE_ARGS_ENV]: JSON.stringify(["-e", childScript]),
      },
      args: [],
      onEvent: () => undefined,
      onChannelMessage: () => undefined,
      onExit: () => undefined,
      recordThreadId: null,
    });

    try {
      const socket = await connected.promise;
      expect(socket.destroyed).toBe(false);

      rpcChild.kill();
      await rpcChild.waitForExit();

      await expect(
        Promise.race([
          grandchildClosed.promise.then(() => "closed"),
          delay(2_000).then(() => "still-alive"),
        ]),
      ).resolves.toBe("closed");
    } finally {
      rpcChild.kill();
      await rpcChild.waitForExit();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 15_000);
});
