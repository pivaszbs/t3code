// oxlint-disable effecttsgo/node-builtin-import -- A byte-level reverse proxy with WebSocket upgrades, and DNS against public resolvers, are Node boundaries.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";

import {
  PhoneRunError,
  type PhoneRunBuild,
  type PhoneRunBuildInput,
  type PhoneRunTarget,
  type PhoneRunTargetList,
} from "@t3tools/contracts/phoneRun";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as PortScanner from "../preview/PortScanner.ts";
import * as NativeBuild from "./NativeBuild.ts";

const TUNNEL_START_TIMEOUT = Duration.seconds(45);
const QUICK_TUNNEL_URL = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const TUNNEL_REGISTERED = /Registered tunnel connection/;
const PUBLIC_RESOLVERS = ["1.1.1.1", "8.8.8.8"];
// Metro routes that act on the host (open an editor or browser, attach a debugger).
const HOST_ONLY_ROUTE =
  /^\/(?:open-stack-frame|open-url|json|inspector|debugger-frontend)(?:[/?]|$)/;

const ExpoManifest = Schema.Struct({
  extra: Schema.optional(
    Schema.Struct({
      expoClient: Schema.optional(
        Schema.Struct({
          name: Schema.optional(Schema.String),
          scheme: Schema.optional(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
        }),
      ),
    }),
  ),
});

const decodeExpoManifest = Schema.decodeOption(Schema.fromJsonString(ExpoManifest));

interface OpenTunnel {
  readonly publicUrl: string;
  readonly scope: Scope.Closeable;
}

interface NativeBuildEntry {
  readonly done: Deferred.Deferred<PhoneRunBuild, PhoneRunError>;
  readonly scope: Scope.Closeable;
}

const buildKey = (input: PhoneRunBuildInput) => `${input.platform}:${input.cwd}`;

export class PhoneRun extends Context.Service<
  PhoneRun,
  {
    readonly list: Effect.Effect<PhoneRunTargetList>;
    readonly open: (port: number) => Effect.Effect<PhoneRunTarget, PhoneRunError>;
    readonly close: (port: number) => Effect.Effect<void>;
    /** Builds and serves a standalone app, joining a build already running for the same input. */
    readonly build: (input: PhoneRunBuildInput) => Effect.Effect<PhoneRunBuild, PhoneRunError>;
    readonly closeBuild: (input: PhoneRunBuildInput) => Effect.Effect<void>;
  }
>()("t3/phoneRun/PhoneRun") {}

/**
 * Forwards to Metro and names the public host in `Forwarded`, so Expo writes
 * manifest URLs the phone can reach instead of Metro's loopback address.
 */
export const listenForwardProxy = (targetPort: number) =>
  Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, PhoneRunError>((resume) => {
      const forwarded = (req: NodeHttp.IncomingMessage) => `host=${req.headers.host};proto=https`;
      const server = NodeHttp.createServer((req, res) => {
        if (HOST_ONLY_ROUTE.test(req.url ?? "")) {
          res.writeHead(403).end();
          return;
        }
        const upstream = NodeHttp.request(
          {
            host: "127.0.0.1",
            port: targetPort,
            method: req.method,
            path: req.url,
            headers: { ...req.headers, forwarded: forwarded(req) },
          },
          (response) => {
            res.writeHead(response.statusCode ?? 502, response.headers);
            response.pipe(res);
          },
        );
        upstream.on("error", () => (res.headersSent ? res.destroy() : res.writeHead(502).end()));
        req.pipe(upstream);
      });
      // Metro's HMR, logs, and dev menu run over WebSockets.
      server.on("upgrade", (req, socket, head) => {
        if (HOST_ONLY_ROUTE.test(req.url ?? "")) {
          socket.destroy();
          return;
        }
        const upstream = NodeNet.connect(targetPort, "127.0.0.1", () => {
          const headers = { ...req.headers, forwarded: forwarded(req) };
          upstream.write(
            `${req.method} ${req.url} HTTP/1.1\r\n${Object.entries(headers)
              .map(([name, value]) => `${name}: ${String(value)}`)
              .join("\r\n")}\r\n\r\n`,
          );
          if (head.length > 0) upstream.write(head);
          upstream.pipe(socket);
          socket.pipe(upstream);
        });
        upstream.on("error", () => socket.destroy());
        socket.on("error", () => upstream.destroy());
      });
      server.once("error", (cause) =>
        resume(Effect.fail(new PhoneRunError({ reason: "tunnel-failed", detail: cause.message }))),
      );
      server.listen(0, "127.0.0.1", () => resume(Effect.succeed(server)));
    }),
    (server) =>
      Effect.sync(() => {
        server.closeAllConnections();
        server.close();
      }),
  );

const awaitPublicDns = (hostname: string) =>
  Effect.forEach(
    PUBLIC_RESOLVERS,
    (server) =>
      Effect.tryPromise({
        try: () => {
          const resolver = new NodeDnsPromises.Resolver({ timeout: 2_000, tries: 1 });
          resolver.setServers([server]);
          return resolver.resolve4(hostname);
        },
        catch: (cause) => new PhoneRunError({ reason: "tunnel-failed", detail: String(cause) }),
      }).pipe(
        Effect.retry(
          Schedule.spaced(Duration.seconds(1)).pipe(
            Schedule.upTo({ duration: Duration.minutes(2) }),
          ),
        ),
      ),
    { concurrency: "unbounded", discard: true },
  );

const make = Effect.gen(function* () {
  const portDiscovery = yield* PortScanner.PortDiscovery;
  const relayClient = yield* RelayClient.RelayClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const httpClient = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const fs = yield* FileSystem.FileSystem;
  const serviceScope = yield* Effect.scope;
  const tunnels = yield* SynchronizedRef.make(new Map<number, OpenTunnel>());
  const builds = yield* SynchronizedRef.make(new Map<string, NativeBuildEntry>());

  const probeText = (port: number, path: string, headers: Record<string, string> = {}) =>
    httpClient.execute(HttpClientRequest.get(`http://127.0.0.1:${port}${path}`, { headers })).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.scoped,
      Effect.timeout(Duration.seconds(3)),
      Effect.option,
    );

  const describe = Effect.fn("PhoneRun.describe")(function* (port: number) {
    const status = yield* probeText(port, "/status");
    if (Option.isNone(status) || !status.value.includes("packager-status:running")) {
      return Option.none<Omit<PhoneRunTarget, "publicUrl">>();
    }
    const manifestText = yield* probeText(port, "/", {
      "expo-platform": "ios",
      accept: "application/expo+json,application/json",
    });
    const client = Option.getOrUndefined(Option.flatMap(manifestText, decodeExpoManifest))?.extra
      ?.expoClient;
    const scheme = typeof client?.scheme === "string" ? client.scheme : client?.scheme?.[0];
    return Option.some({
      port,
      name: client?.name?.trim() || null,
      scheme: scheme?.trim() || null,
    });
  });

  const publicUrlOf = (port: number) =>
    SynchronizedRef.get(tunnels).pipe(Effect.map((open) => open.get(port)?.publicUrl ?? null));

  const list: Effect.Effect<PhoneRunTargetList> = Effect.gen(function* () {
    const servers = yield* portDiscovery.scan();
    const ports = [...new Set(servers.map((server) => server.port))];
    const described = yield* Effect.forEach(ports, describe, { concurrency: 8 });
    const targets = yield* Effect.forEach(Arr.getSomes(described), (target) =>
      publicUrlOf(target.port).pipe(Effect.map((publicUrl) => ({ ...target, publicUrl }))),
    );
    const ready = yield* Effect.forEach((yield* SynchronizedRef.get(builds)).values(), (entry) =>
      Deferred.poll(entry.done).pipe(
        Effect.flatMap((done) =>
          Option.match(done, { onNone: () => Effect.succeedNone, onSome: Effect.option }),
        ),
      ),
    );
    return { targets, builds: Arr.getSomes(ready) };
  }).pipe(Effect.withSpan("PhoneRun.list"));

  /** Opens a quick tunnel to what `serve` listens on; `onExit` runs if the tunnel client dies. */
  const startTunnel = Effect.fn("PhoneRun.startTunnel")(function* (
    parent: Scope.Scope,
    serve: Effect.Effect<NodeNet.AddressInfo, PhoneRunError, Scope.Scope>,
    onExit: (scope: Scope.Closeable) => Effect.Effect<void>,
  ) {
    const executable = yield* relayClient.install.pipe(
      Effect.mapError(
        (cause) => new PhoneRunError({ reason: "tunnel-unavailable", detail: cause.message }),
      ),
    );
    const scope = yield* Scope.fork(parent, "sequential");
    const started = Effect.gen(function* () {
      const address = yield* serve;
      const child = yield* spawner
        .spawn(
          ChildProcess.make(
            executable.executablePath,
            ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${address.port}`],
            { shell: false, stdout: "pipe", stderr: "pipe" },
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) => new PhoneRunError({ reason: "tunnel-failed", detail: cause.message }),
          ),
        );
      const url = yield* Deferred.make<string>();
      const registered = yield* Deferred.make<void>();
      yield* child.all.pipe(
        Stream.decodeText(),
        Stream.splitLines,
        Stream.runForEach((line) => {
          const match = QUICK_TUNNEL_URL.exec(line);
          if (match) return Deferred.succeed(url, match[0]);
          if (TUNNEL_REGISTERED.test(line)) return Deferred.succeed(registered, undefined);
          return Effect.void;
        }),
        Effect.ignore,
        Effect.forkScoped,
      );
      // A tunnel whose client exits is gone; forget it so the next open starts a new one.
      yield* child.exitCode.pipe(
        Effect.ignore,
        Effect.andThen(onExit(scope)),
        Effect.andThen(Scope.close(scope, Exit.void)),
        Effect.forkIn(parent),
      );
      // The URL prints before the edge accepts it, and public DNS lags registration by seconds.
      // A phone that resolves the name early caches NXDOMAIN, so hand it out only once it resolves.
      const publicUrl = yield* Effect.all([Deferred.await(url), Deferred.await(registered)]).pipe(
        Effect.map(([publicUrl]) => publicUrl),
        Effect.tap((publicUrl) => awaitPublicDns(new URL(publicUrl).hostname)),
        Effect.timeoutOrElse({
          duration: TUNNEL_START_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new PhoneRunError({
                reason: "tunnel-failed",
                detail: "The tunnel did not connect in time.",
              }),
            ),
        }),
      );
      yield* Effect.logInfo("Phone run tunnel open", { publicUrl });
      return { publicUrl, scope } satisfies OpenTunnel;
    }).pipe(Effect.provideService(Scope.Scope, scope));
    return yield* started.pipe(Effect.onError(() => Scope.close(scope, Exit.void)));
  });

  const open = Effect.fn("PhoneRun.open")(function* (port: number) {
    const target = yield* describe(port);
    if (Option.isNone(target)) return yield* new PhoneRunError({ reason: "not-metro" });
    const tunnel = yield* SynchronizedRef.modifyEffect(tunnels, (current) => {
      const existing = current.get(port);
      if (existing) return Effect.succeed([existing, current] as const);
      const serve = listenForwardProxy(port).pipe(
        Effect.map((proxy) => proxy.address() as NodeNet.AddressInfo),
      );
      const forget = (scope: Scope.Closeable) =>
        SynchronizedRef.update(tunnels, (open) => {
          const next = new Map(open);
          if (next.get(port)?.scope === scope) next.delete(port);
          return next;
        });
      return startTunnel(serviceScope, serve, forget).pipe(
        Effect.map((started) => [started, new Map(current).set(port, started)] as const),
      );
    });
    return { ...target.value, publicUrl: tunnel.publicUrl };
  });

  const close = Effect.fn("PhoneRun.close")(function* (port: number) {
    const tunnel = yield* SynchronizedRef.modify(tunnels, (current) => {
      const next = new Map(current);
      const existing = next.get(port);
      next.delete(port);
      return [existing, next] as const;
    });
    if (tunnel) yield* Scope.close(tunnel.scope, Exit.void);
  });

  // Awaiters of a stopped build see it fail rather than wait on an interrupted fiber.
  const forgetBuild = (key: string, entry: NativeBuildEntry) =>
    SynchronizedRef.update(builds, (current) => {
      if (current.get(key) !== entry) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    }).pipe(
      Effect.andThen(
        Deferred.fail(
          entry.done,
          new PhoneRunError({ reason: "build-failed", detail: "The build was stopped." }),
        ),
      ),
      Effect.andThen(Scope.close(entry.scope, Exit.void)),
    );

  const runBuild = Effect.fn("PhoneRun.runBuild")(function* (
    input: PhoneRunBuildInput,
    entry: NativeBuildEntry,
  ) {
    const appDir = yield* NativeBuild.findExpoApp(input.cwd);
    if (Option.isNone(appDir)) return yield* new PhoneRunError({ reason: "not-expo" });
    const outDir = yield* fs
      .makeTempDirectory({ prefix: "t3-phone-build-" })
      .pipe(
        Effect.mapError(
          (cause) => new PhoneRunError({ reason: "build-failed", detail: cause.message }),
        ),
      );
    yield* Scope.addFinalizer(
      entry.scope,
      fs.remove(outDir, { recursive: true }).pipe(Effect.ignore),
    );
    yield* Effect.logInfo("Phone build started", {
      appDir: appDir.value,
      platform: input.platform,
    });
    const artifact = yield* NativeBuild.buildNative(appDir.value, input.platform, outDir);
    const serve = NativeBuild.listenArtifactServer(artifact).pipe(
      Effect.map((server) => server.address() as NodeNet.AddressInfo),
    );
    // A dead tunnel takes its build with it; the next request builds again.
    const tunnel = yield* startTunnel(entry.scope, serve, () =>
      forgetBuild(buildKey(input), entry),
    );
    return {
      cwd: input.cwd,
      platform: input.platform,
      name: artifact.name,
      installUrl:
        input.platform === "ios"
          ? `itms-services://?action=download-manifest&url=${encodeURIComponent(`${tunnel.publicUrl}/manifest.plist`)}`
          : `${tunnel.publicUrl}${NativeBuild.artifactPath(input.platform)}`,
    } satisfies PhoneRunBuild;
  });

  const build = Effect.fn("PhoneRun.build")(function* (input: PhoneRunBuildInput) {
    const key = buildKey(input);
    const entry = yield* SynchronizedRef.modifyEffect(builds, (current) => {
      const existing = current.get(key);
      if (existing) return Effect.succeed([existing, current] as const);
      return Effect.gen(function* () {
        const entry: NativeBuildEntry = {
          scope: yield* Scope.fork(serviceScope, "sequential"),
          done: yield* Deferred.make<PhoneRunBuild, PhoneRunError>(),
        };
        // The build outlives the request, so a phone that drops off mid-build can rejoin it.
        yield* runBuild(input, entry).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          Effect.exit,
          Effect.flatMap((exit) =>
            Deferred.done(entry.done, exit).pipe(
              Effect.andThen(Exit.isFailure(exit) ? forgetBuild(key, entry) : Effect.void),
            ),
          ),
          Effect.forkIn(entry.scope),
        );
        return [entry, new Map(current).set(key, entry)] as const;
      });
    });
    return yield* Deferred.await(entry.done);
  });

  const closeBuild = Effect.fn("PhoneRun.closeBuild")(function* (input: PhoneRunBuildInput) {
    const entry = (yield* SynchronizedRef.get(builds)).get(buildKey(input));
    if (entry) yield* forgetBuild(buildKey(input), entry);
  });

  return PhoneRun.of({ list, open, close, build, closeBuild });
});

export const layer = Layer.effect(PhoneRun, make).pipe(Layer.provide(FetchHttpClient.layer));
