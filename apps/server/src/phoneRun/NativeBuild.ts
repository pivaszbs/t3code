// oxlint-disable effecttsgo/node-builtin-import -- Serving a build to the tunnel streams files through Node's HTTP server.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";

import { PhoneRunError, type PhoneRunPlatform } from "@t3tools/contracts/phoneRun";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export interface NativeArtifact {
  readonly platform: PhoneRunPlatform;
  readonly name: string | null;
  readonly file: string;
  readonly bundleId: string;
  readonly version: string;
}

const EXPO_CONFIG_FILES = ["app.json", "app.config.ts", "app.config.js", "app.config.mjs"];
const WORKSPACE_FOLDERS = ["", "apps", "packages"];

const PackageJson = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  devDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const decodePackageJson = Schema.decodeOption(Schema.fromJsonString(PackageJson));

const ExpoConfig = Schema.Struct({
  name: Schema.optional(Schema.String),
  ios: Schema.optional(Schema.Struct({ appleTeamId: Schema.optional(Schema.String) })),
});
const decodeExpoConfig = Schema.decodeOption(Schema.fromJsonString(ExpoConfig));

const buildFailed = (detail: string) => new PhoneRunError({ reason: "build-failed", detail });

/** The Expo app at `cwd`, or the first one in a workspace folder below it. */
export const findExpoApp = Effect.fn("NativeBuild.findExpoApp")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isExpoApp = Effect.fnUntraced(function* (dir: string) {
    const pkg = Option.flatMap(
      yield* fs.readFileString(path.join(dir, "package.json")).pipe(Effect.option),
      decodePackageJson,
    );
    if (Option.isNone(pkg)) return false;
    const { dependencies, devDependencies } = pkg.value;
    if (dependencies?.expo === undefined && devDependencies?.expo === undefined) return false;
    for (const file of EXPO_CONFIG_FILES) {
      if (yield* fs.exists(path.join(dir, file)).pipe(Effect.orElseSucceed(() => false))) {
        return true;
      }
    }
    return false;
  });
  if (yield* isExpoApp(cwd)) return Option.some(cwd);
  for (const folder of WORKSPACE_FOLDERS) {
    const parent = path.join(cwd, folder);
    const children = yield* fs.readDirectory(parent).pipe(Effect.orElseSucceed(() => []));
    for (const child of children.toSorted()) {
      if (child.startsWith(".") || child === "node_modules") continue;
      if (yield* isExpoApp(path.join(parent, child))) return Option.some(path.join(parent, child));
    }
  }
  return Option.none<string>();
});

const escapeXml = (value: string) =>
  value.replace(/[<>&"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The over-the-air install manifest iOS reads from an `itms-services` link. */
const iosInstallManifest = (artifact: NativeArtifact, ipaUrl: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>items</key><array><dict>
<key>assets</key><array><dict><key>kind</key><string>software-package</string><key>url</key><string>${escapeXml(ipaUrl)}</string></dict></array>
<key>metadata</key><dict><key>bundle-identifier</key><string>${escapeXml(artifact.bundleId)}</string><key>bundle-version</key><string>${escapeXml(artifact.version)}</string><key>kind</key><string>software</string><key>title</key><string>${escapeXml(artifact.name ?? artifact.bundleId)}</string></dict>
</dict></array></dict></plist>
`;

export const artifactPath = (platform: PhoneRunPlatform) =>
  platform === "ios" ? "/app.ipa" : "/app.apk";

/** Serves one build, plus its iOS install manifest, on a loopback port for the tunnel. */
export const listenArtifactServer = (artifact: NativeArtifact) =>
  Effect.acquireRelease(
    Effect.callback<NodeHttp.Server, PhoneRunError>((resume) => {
      const server = NodeHttp.createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        if (artifact.platform === "ios" && url.pathname === "/manifest.plist") {
          res.writeHead(200, { "content-type": "application/xml" });
          res.end(iosInstallManifest(artifact, `https://${req.headers.host}/app.ipa`));
          return;
        }
        if (url.pathname !== artifactPath(artifact.platform)) {
          res.writeHead(404).end();
          return;
        }
        NodeFS.stat(artifact.file, (error, stat) => {
          if (error) {
            res.writeHead(404).end();
            return;
          }
          res.writeHead(200, {
            "content-type":
              artifact.platform === "ios"
                ? "application/octet-stream"
                : "application/vnd.android.package-archive",
            "content-length": stat.size,
          });
          NodeFS.createReadStream(artifact.file).pipe(res);
        });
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

/** Build tools print thousands of lines; the errors near the end are what a person needs. */
const summarizeOutput = (lines: ReadonlyArray<string>) => {
  const errors = lines.filter((line) => /\berror\b|FAILED|Error:/.test(line)).slice(-8);
  return (errors.length > 0 ? errors : lines.slice(-15)).join("\n");
};

const run = Effect.fn("NativeBuild.run")(function* (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make(command, args, {
        cwd,
        shell: false,
        extendEnv: true,
        env: { CI: "1" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    )
    .pipe(Effect.mapError((cause) => buildFailed(`${command}: ${cause.message}`)));
  const lines: Array<string> = [];
  const output = yield* child.all.pipe(
    Stream.decodeText(),
    Stream.splitLines,
    Stream.runForEach((line) =>
      Effect.sync(() => {
        lines.push(line);
        if (lines.length > 2_000) lines.shift();
      }),
    ),
    Effect.ignore,
    Effect.forkScoped,
  );
  const exitCode = yield* child.exitCode.pipe(
    Effect.mapError((cause) => buildFailed(`${command}: ${cause.message}`)),
  );
  yield* Fiber.join(output);
  if (Number(exitCode) !== 0) {
    yield* Effect.logWarning("Phone build step failed", { command, args, output: lines });
    return yield* buildFailed(
      `${command} ${args[0] ?? ""} exited with code ${exitCode}.\n${summarizeOutput(lines)}`,
    );
  }
}, Effect.scoped);

const read = (command: string, args: ReadonlyArray<string>, cwd?: string) =>
  ChildProcessSpawner.ChildProcessSpawner.pipe(
    Effect.flatMap((spawner) =>
      spawner.string(ChildProcess.make(command, args, { cwd, shell: false, stdin: "ignore" })),
    ),
    Effect.option,
  );

const readExpoConfig = (appDir: string) =>
  read("npx", ["--no", "expo", "config", "--json", "--type", "public"], appDir).pipe(
    Effect.map((text) =>
      Option.flatMap(text, (json) => decodeExpoConfig(json.slice(json.indexOf("{")))),
    ),
  );

/** The team Xcode signs with: a paid team when the signed-in account has one. */
const xcodeTeam = read("defaults", [
  "read",
  "com.apple.dt.Xcode",
  "IDEProvisioningTeamByIdentifier",
]).pipe(
  Effect.map((text) => {
    const teams = [
      ...Option.getOrElse(text, () => "").matchAll(
        /isFreeProvisioningTeam = (\d);\s*teamID = (\w+);/g,
      ),
    ].map(([, free, id]) => ({ free: free === "1", id: id! }));
    return (teams.find((team) => !team.free) ?? teams[0])?.id ?? null;
  }),
);

const prebuild = (appDir: string, platform: PhoneRunPlatform) =>
  run("npx", ["--no", "expo", "prebuild", "--platform", platform], appDir);

const buildIos = Effect.fn("NativeBuild.buildIos")(function* (
  appDir: string,
  outDir: string,
  configuredTeam: string | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ios = path.join(appDir, "ios");
  if (!(yield* fs.exists(ios).pipe(Effect.orElseSucceed(() => false)))) {
    yield* prebuild(appDir, "ios");
  } else if (!(yield* fs.exists(path.join(ios, "Pods")).pipe(Effect.orElseSucceed(() => false)))) {
    yield* run("pod", ["install"], ios);
  }
  const workspace = (yield* fs.readDirectory(ios).pipe(Effect.orElseSucceed(() => []))).find(
    (name) => name.endsWith(".xcworkspace"),
  );
  if (workspace === undefined) return yield* buildFailed("The iOS project has no workspace.");
  const team = configuredTeam ?? (yield* xcodeTeam);
  if (team === null) {
    return yield* buildFailed(
      "No signing team. Sign in to Xcode with your Apple account, or set ios.appleTeamId in the app config.",
    );
  }
  const archive = path.join(outDir, "App.xcarchive");
  const exportOptions = path.join(outDir, "ExportOptions.plist");
  yield* fs
    .writeFileString(
      exportOptions,
      `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>method</key><string>debugging</string><key>teamID</key><string>${escapeXml(team)}</string><key>signingStyle</key><string>automatic</string><key>thinning</key><string>&lt;none&gt;</string></dict></plist>
`,
    )
    .pipe(Effect.mapError((cause) => buildFailed(cause.message)));
  // Development signing: the phone must be registered to the team, as Xcode does when it is plugged in.
  const provisioning = ["-allowProvisioningUpdates", "-allowProvisioningDeviceRegistration"];
  yield* run(
    "xcodebuild",
    [
      "-workspace",
      path.join(ios, workspace),
      "-scheme",
      path.basename(workspace, ".xcworkspace"),
      "-configuration",
      "Release",
      "-destination",
      "generic/platform=iOS",
      "-archivePath",
      archive,
      ...provisioning,
      `DEVELOPMENT_TEAM=${team}`,
      "archive",
    ],
    ios,
  );
  const exported = path.join(outDir, "export");
  yield* run(
    "xcodebuild",
    [
      "-exportArchive",
      "-archivePath",
      archive,
      "-exportPath",
      exported,
      "-exportOptionsPlist",
      exportOptions,
      ...provisioning,
    ],
    ios,
  );
  const ipa = (yield* fs.readDirectory(exported).pipe(Effect.orElseSucceed(() => []))).find(
    (name) => name.endsWith(".ipa"),
  );
  if (ipa === undefined) return yield* buildFailed("The export produced no .ipa.");
  const property = (key: string) =>
    read("plutil", [
      "-extract",
      `ApplicationProperties.${key}`,
      "raw",
      "-o",
      "-",
      path.join(archive, "Info.plist"),
    ]).pipe(Effect.map((value) => Option.getOrElse(value, () => "").trim()));
  return {
    file: path.join(exported, ipa),
    bundleId: yield* property("CFBundleIdentifier"),
    version: (yield* property("CFBundleShortVersionString")) || "1.0",
  };
});

const buildAndroid = Effect.fn("NativeBuild.buildAndroid")(function* (
  appDir: string,
  outDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const android = path.join(appDir, "android");
  if (!(yield* fs.exists(android).pipe(Effect.orElseSucceed(() => false)))) {
    yield* prebuild(appDir, "android");
  }
  const windows = (yield* HostProcess.Platform) === "win32";
  yield* run(
    path.join(android, windows ? "gradlew.bat" : "gradlew"),
    ["app:assembleRelease"],
    android,
  );
  // Expo's template signs release builds with the debug keystore, so the APK installs as is.
  const file = path.join(outDir, "app-release.apk");
  yield* fs
    .copyFile(path.join(android, "app/build/outputs/apk/release/app-release.apk"), file)
    .pipe(Effect.mapError((cause) => buildFailed(`No release APK was produced. ${cause.message}`)));
  return { file, bundleId: "", version: "" };
});

/** Builds the Expo app at `appDir` as a standalone native app, with its JavaScript embedded. */
export const buildNative = Effect.fn("NativeBuild.build")(function* (
  appDir: string,
  platform: PhoneRunPlatform,
  outDir: string,
) {
  if (platform === "ios" && (yield* HostProcess.Platform) !== "darwin") {
    return yield* new PhoneRunError({ reason: "unsupported-host" });
  }
  const config = yield* readExpoConfig(appDir);
  const name = Option.getOrUndefined(config)?.name?.trim() || null;
  const built =
    platform === "ios"
      ? yield* buildIos(appDir, outDir, Option.getOrUndefined(config)?.ios?.appleTeamId)
      : yield* buildAndroid(appDir, outDir);
  return { platform, name, ...built } satisfies NativeArtifact;
});
