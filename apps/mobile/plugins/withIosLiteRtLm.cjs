const fs = require("node:fs");
const path = require("node:path");

const { withDangerousMod, withXcodeProject } = require("expo/config-plugins");

const MODULE_MAP_MARKER = "# t3code: header-less T3VoiceTranscription module map";
// React Native builds every static pod with a Swift package dependency into one shared
// products dir. Two umbrella module maps there (ClerkExpo and this one) make clang fail with
// "Umbrella for module already covers this directory". The pod exposes no Objective-C API.
const MODULE_MAP_REWRITE = `${MODULE_MAP_MARKER}
    Dir.glob(File.join(installer.sandbox.root, "{Headers/*,Target Support Files}/T3VoiceTranscription/T3VoiceTranscription.modulemap")).each do |module_map|
      File.write(module_map, "module T3VoiceTranscription {\\n  export *\\n}\\n")
    end
`;

const EMBED_PHASE_NAME = "Embed LiteRT-LM";
// LiteRT-LM ships CLiteRTLM as a dynamic binary target. Linked through a static pod, nothing
// copies it into the app, and dyld aborts at launch with "Library not loaded".
const EMBED_SCRIPT = [
  "set -e",
  'XCFRAMEWORK="${BUILD_DIR%/Build/*}/SourcePackages/artifacts/litert-lm/CLiteRTLM/CLiteRTLM.xcframework"',
  'case "$PLATFORM_NAME" in iphonesimulator) SLICE=ios-arm64-simulator ;; *) SLICE=ios-arm64 ;; esac',
  'SOURCE="$XCFRAMEWORK/$SLICE/CLiteRTLM.framework"',
  'if [ ! -d "$SOURCE" ]; then',
  '  echo "error: CLiteRTLM.framework not found at $SOURCE"',
  "  exit 1",
  "fi",
  'DEST="${TARGET_BUILD_DIR}/${FRAMEWORKS_FOLDER_PATH}"',
  'mkdir -p "$DEST"',
  'rsync -a --delete "$SOURCE" "$DEST/"',
  'if [ "${CODE_SIGNING_ALLOWED}" != "NO" ] && [ -n "${EXPANDED_CODE_SIGN_IDENTITY}" ]; then',
  '  codesign --force --sign "${EXPANDED_CODE_SIGN_IDENTITY}" --timestamp=none "$DEST/CLiteRTLM.framework"',
  "fi",
].join("\n");

function withLiteRtLmModuleMap(config) {
  return withDangerousMod(config, [
    "ios",
    (nextConfig) => {
      const podfilePath = path.join(nextConfig.modRequest.platformProjectRoot, "Podfile");
      const podfile = fs.readFileSync(podfilePath, "utf8");
      if (podfile.includes(MODULE_MAP_MARKER)) {
        return nextConfig;
      }

      const postInstallStart = "post_install do |installer|\n";
      if (!podfile.includes(postInstallStart)) {
        throw new Error(
          "Unable to patch the T3VoiceTranscription module map: post_install is missing.",
        );
      }

      fs.writeFileSync(
        podfilePath,
        podfile.replace(postInstallStart, `${postInstallStart}${MODULE_MAP_REWRITE}`),
        "utf8",
      );
      return nextConfig;
    },
  ]);
}

function withLiteRtLmEmbed(config) {
  return withXcodeProject(config, (nextConfig) => {
    const project = nextConfig.modResults;
    const target = project.getFirstTarget();
    const phases = project.hash.project.objects.PBXShellScriptBuildPhase ?? {};
    const alreadyAdded = Object.values(phases).some(
      (phase) => phase && phase.name === `"${EMBED_PHASE_NAME}"`,
    );
    if (!alreadyAdded) {
      const { uuid } = project.addBuildPhase(
        [],
        "PBXShellScriptBuildPhase",
        EMBED_PHASE_NAME,
        target.uuid,
        { shellPath: "/bin/sh", shellScript: EMBED_SCRIPT },
      );
      project.hash.project.objects.PBXShellScriptBuildPhase[uuid].alwaysOutOfDate = 1;
    }
    return nextConfig;
  });
}

module.exports = function withIosLiteRtLm(config) {
  return withLiteRtLmEmbed(withLiteRtLmModuleMap(config));
};
