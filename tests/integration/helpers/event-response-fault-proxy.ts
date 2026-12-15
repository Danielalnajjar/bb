import http from "node:http";
import net from "node:net";

export interface LoseEventResponsesArgs {
  count: number;
  matches: (eventTypes: readonly string[]) => boolean;
}

export interface EventResponseFaultProxy {
  close(): Promise<void>;
  loseEventResponses(args: LoseEventResponsesArgs): void;
  lostEventResponses(): number;
  url: string;
}

function eventTypesOf(body: Buffer): string[] {
  const parsed: unknown = JSON.parse(body.toString("utf8"));
  if (typeof parsed !== "object" || parsed === null) return [];
  const groups = (parsed as { eventGroups?: unknown }).eventGroups;
  if (!Array.isArray(groups)) return [];
  return groups.flatMap((group: { events?: unknown }) =>
    Array.isArray(group.events)
      ? group.events.map((event: { type?: unknown }) => String(event.type))
      : [],
  );
}

function readBody(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

export async function startEventResponseFaultProxy(
  serverUrl: string,
): Promise<EventResponseFaultProxy> {
  const upstream = new URL(serverUrl);
  const sockets = new Set<net.Socket>();
  const track = (socket: net.Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  let armed: LoseEventResponsesArgs | null = null;
  let lost = 0;

  const proxy = http.createServer((request, response) => {
    void (async () => {
      const body = await readBody(request);
      const isEventPost =
        request.method === "POST" &&
        (request.url ?? "").endsWith("/session/events");
      const upstreamRequest = http.request({
        host: upstream.hostname,
        port: Number(upstream.port),
        method: request.method,
        path: request.url,
        headers: request.headers,
      });
      upstreamRequest.end(body);
      const upstreamResponse = await new Promise<http.IncomingMessage>(
        (resolve, reject) => {
          upstreamRequest.once("response", resolve);
          upstreamRequest.once("error", reject);
        },
      );
      const responseBody = await readBody(upstreamResponse);
      if (
        isEventPost &&
        armed !== null &&
        armed.count > 0 &&
        upstreamResponse.statusCode === 200 &&
        armed.matches(eventTypesOf(body))
      ) {
        armed.count -= 1;
        lost += 1;
        request.socket.resetAndDestroy();
        return;
      }
      response.writeHead(
        upstreamResponse.statusCode ?? 502,
        upstreamResponse.headers,
      );
      response.end(responseBody);
    })().catch(() => {
      request.socket.destroy();
    });
  });
  proxy.on("connection", track);
  proxy.on("upgrade", (request, client, head) => {
    const target = net.connect(Number(upstream.port), upstream.hostname);
    track(target);
    client.on("error", () => target.destroy());
    target.on("error", () => client.destroy());
    target.once("connect", () => {
      const headerLines = [
        `${request.method} ${request.url} HTTP/1.1`,
        ...Object.entries(request.headers).flatMap(([name, value]) =>
          (Array.isArray(value) ? value : [value]).map(
            (item) => `${name}: ${item}`,
          ),
        ),
      ];
      target.write(`${headerLines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) target.write(head);
      client.pipe(target).pipe(client);
    });
  });
  await new Promise<void>((resolve) =>
    proxy.listen(0, upstream.hostname, resolve),
  );
  const address = proxy.address();
  if (address === null || typeof address === "string") {
    throw new Error("Event response fault proxy has no port");
  }
  return {
    url: `http://${upstream.hostname}:${address.port}`,
    loseEventResponses(args) {
      armed = { ...args };
    },
    lostEventResponses() {
      return lost;
    },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => proxy.close(() => resolve()));
    },
  };
}
