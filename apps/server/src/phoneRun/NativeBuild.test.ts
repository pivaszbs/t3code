// oxlint-disable effecttsgo/node-builtin-import -- Fetches from the artifact server over Node HTTP.
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { findExpoApp, listenArtifactServer } from "./NativeBuild.ts";

const get = (port: number, path: string) =>
  Effect.callback<{ status: number; body: string }>((resume) => {
    NodeHttp.get(
      { host: "127.0.0.1", port, path, headers: { host: "quiet-river.trycloudflare.com" } },
      (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk.toString()));
        response.on("end", () =>
          resume(Effect.succeed({ status: response.statusCode ?? 0, body })),
        );
      },
    );
  });

describe("NativeBuild", () => {
  it.effect("finds the Expo app in the thread folder or a workspace package below it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const write = (file: string, content: string) =>
        fs
          .makeDirectory(path.dirname(path.join(root, file)), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(path.join(root, file), content)));
      yield* write("package.json", JSON.stringify({ devDependencies: { turbo: "2" } }));
      // A library that depends on Expo but has no app config is not an app.
      yield* write("packages/ui/package.json", JSON.stringify({ dependencies: { expo: "54" } }));
      yield* write("apps/web/package.json", JSON.stringify({ dependencies: { react: "19" } }));
      yield* write("apps/web/app.json", "{}");
      yield* write("apps/mobile/package.json", JSON.stringify({ dependencies: { expo: "54" } }));
      yield* write("apps/mobile/app.config.ts", "export default {}");

      expect(yield* findExpoApp(root)).toEqual(Option.some(path.join(root, "apps/mobile")));
      expect(yield* findExpoApp(path.join(root, "apps/mobile"))).toEqual(
        Option.some(path.join(root, "apps/mobile")),
      );
      expect(yield* findExpoApp(path.join(root, "apps/web"))).toEqual(Option.none());
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("serves the build and an install manifest that points back through the tunnel", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const file = yield* fs.makeTempFileScoped({ suffix: ".ipa" });
      yield* fs.writeFileString(file, "ipa-bytes");
      const server = yield* listenArtifactServer({
        platform: "ios",
        name: "Demo & Co",
        file,
        bundleId: "dev.example.demo",
        version: "1.2.0",
      });
      const port = (server.address() as NodeNet.AddressInfo).port;

      const manifest = yield* get(port, "/manifest.plist");
      expect(manifest.body).toContain(
        "<string>https://quiet-river.trycloudflare.com/app.ipa</string>",
      );
      expect(manifest.body).toContain("<string>dev.example.demo</string>");
      expect(manifest.body).toContain("<string>Demo &#38; Co</string>");
      expect(yield* get(port, "/app.ipa")).toEqual({ status: 200, body: "ipa-bytes" });
      expect((yield* get(port, "/app.apk")).status).toBe(404);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
