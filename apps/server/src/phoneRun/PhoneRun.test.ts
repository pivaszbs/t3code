// oxlint-disable effecttsgo/node-builtin-import -- The fixture stands in for Metro's Node HTTP server.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { listenForwardProxy } from "./PhoneRun.ts";

const fakeMetro = Effect.acquireRelease(
  Effect.callback<NodeHttp.Server>((resume) => {
    const server = NodeHttp.createServer((req, res) => {
      res.end(JSON.stringify({ path: req.url, forwarded: req.headers.forwarded ?? null }));
    });
    server.on("upgrade", (req, socket) => {
      socket.end(
        `HTTP/1.1 101 Switching Protocols\r\nx-forwarded-seen: ${req.headers.forwarded}\r\n\r\n`,
      );
    });
    server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
  }),
  (server) => Effect.sync(() => server.close()),
);

const portOf = (server: NodeHttp.Server) => (server.address() as NodeNet.AddressInfo).port;

const get = (port: number, path: string) =>
  Effect.callback<{ status: number; body: string }>((resume) => {
    NodeHttp.get(
      { host: "127.0.0.1", port, path, headers: { host: "demo.trycloudflare.com" } },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk.toString()));
        response.on("end", () =>
          resume(Effect.succeed({ status: response.statusCode ?? 0, body })),
        );
      },
    );
  });

const upgrade = (port: number, path: string) =>
  Effect.callback<string>((resume) => {
    const socket = NodeNet.connect(port, "127.0.0.1", () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: demo.trycloudflare.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      );
    });
    let response = "";
    socket.on("data", (chunk) => (response += chunk.toString()));
    socket.on("close", () => resume(Effect.succeed(response)));
  });

describe("listenForwardProxy", () => {
  it.live("names the public host to Metro and keeps host-side routes private", () =>
    Effect.gen(function* () {
      const metro = yield* fakeMetro;
      const proxy = yield* listenForwardProxy(portOf(metro));

      const status = yield* get(portOf(proxy), "/status");
      expect(JSON.parse(status.body)).toEqual({
        path: "/status",
        forwarded: "host=demo.trycloudflare.com;proto=https",
      });

      for (const path of ["/open-url", "/open-stack-frame", "/json/list", "/inspector/device"]) {
        expect((yield* get(portOf(proxy), path)).status).toBe(403);
      }

      expect(yield* upgrade(portOf(proxy), "/hot")).toContain(
        "x-forwarded-seen: host=demo.trycloudflare.com;proto=https",
      );
      expect(yield* upgrade(portOf(proxy), "/inspector/debug")).toBe("");
    }).pipe(Effect.scoped),
  );
});
