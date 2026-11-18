import * as Schema from "effect/Schema";

import { PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

const DevServerPort = PositiveInt.check(Schema.isLessThan(65536));

/** A Metro dev server on the environment that a phone can run through a public tunnel. */
export const PhoneRunTarget = Schema.Struct({
  port: DevServerPort,
  /** The app's name from its manifest, when Metro serves one. */
  name: Schema.NullOr(TrimmedNonEmptyString),
  /** The development build's URL scheme, when the app declares one. */
  scheme: Schema.NullOr(TrimmedNonEmptyString),
  /** The open tunnel's https origin, while one is open. */
  publicUrl: Schema.NullOr(TrimmedNonEmptyString),
});
export type PhoneRunTarget = typeof PhoneRunTarget.Type;

export const PhoneRunPlatform = Schema.Literals(["ios", "android"]);
export type PhoneRunPlatform = typeof PhoneRunPlatform.Type;

export const PhoneRunBuildInput = Schema.Struct({
  /** The thread's working directory; the Expo app is it or a workspace package below it. */
  cwd: TrimmedNonEmptyString,
  platform: PhoneRunPlatform,
});
export type PhoneRunBuildInput = typeof PhoneRunBuildInput.Type;

/** A standalone native build of an Expo app, served to phones through a public tunnel. */
export const PhoneRunBuild = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  platform: PhoneRunPlatform,
  name: Schema.NullOr(TrimmedNonEmptyString),
  /** Opening it installs the build: an `itms-services` link on iOS, the APK's https URL on Android. */
  installUrl: TrimmedNonEmptyString,
});
export type PhoneRunBuild = typeof PhoneRunBuild.Type;

export const PhoneRunTargetList = Schema.Struct({
  targets: Schema.Array(PhoneRunTarget),
  builds: Schema.Array(PhoneRunBuild),
});
export type PhoneRunTargetList = typeof PhoneRunTargetList.Type;

export const PhoneRunPortInput = Schema.Struct({ port: DevServerPort });
export type PhoneRunPortInput = typeof PhoneRunPortInput.Type;

export class PhoneRunError extends Schema.TaggedError<PhoneRunError>()("PhoneRunError", {
  reason: Schema.Literals([
    "not-metro",
    "not-expo",
    "unsupported-host",
    "build-failed",
    "tunnel-unavailable",
    "tunnel-failed",
  ]),
  detail: Schema.optional(Schema.String),
}) {
  override get message() {
    switch (this.reason) {
      case "not-metro":
        return "No Metro dev server is answering on that port.";
      case "not-expo":
        return "No Expo app was found in this thread's folder.";
      case "unsupported-host":
        return "iOS builds need an environment on a Mac with Xcode.";
      case "build-failed":
        return `The native build failed.${this.detail ? `\n\n${this.detail}` : ""}`;
      case "tunnel-unavailable":
        return `The tunnel client is not available on this environment.${this.detail ? ` ${this.detail}` : ""}`;
      case "tunnel-failed":
        return `The tunnel did not start.${this.detail ? ` ${this.detail}` : ""}`;
    }
  }
}
