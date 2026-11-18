import type { EnvironmentId, PhoneRunBuild, PhoneRunTarget } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { Linking, Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";
import { phoneRunLinks, phoneRunTargetLabel } from "./phoneRunLinks";

const SHARED_NOTE = "Anyone with this address can download it until you stop sharing.";

const openUrl = (label: string, url: string) =>
  void Linking.openURL(url).catch(() =>
    Dialog.alert(`${label} is not installed`, `Could not open ${url}.`),
  );

/**
 * Runs the thread's app on this phone, either live from a Metro dev server or as a standalone
 * native build. The environment serves both through a public tunnel, so this works over T3 Connect.
 */
export function useRunOnPhone(environmentId: EnvironmentId | null, cwd: string | null) {
  const list = useAtomCommand(previewEnvironment.phoneRunList, "dev server list");
  const open = useAtomCommand(previewEnvironment.phoneRunOpen, "run on phone");
  const close = useAtomCommand(previewEnvironment.phoneRunClose, "stop running on phone");
  const build = useAtomCommand(previewEnvironment.phoneRunBuild, "native build");
  const closeBuild = useAtomCommand(previewEnvironment.phoneRunCloseBuild, "stop sharing build");
  const platform = Platform.OS === "ios" || Platform.OS === "android" ? Platform.OS : null;
  const buildInput = cwd === null || platform === null ? null : { cwd, platform };

  const launch = (target: PhoneRunTarget) => {
    Dialog.alert(phoneRunTargetLabel(target), `Served from ${target.publicUrl}. ${SHARED_NOTE}`, [
      ...phoneRunLinks(target).map((link) => ({
        text: link.label,
        onPress: () => openUrl(link.label, link.url),
      })),
      { text: "Cancel", style: "cancel" as const },
    ]);
  };

  const chooseTarget = (target: PhoneRunTarget) => {
    if (environmentId === null) return;
    if (target.publicUrl === null) {
      void open({ environmentId, input: { port: target.port } }).then((result) => {
        if (AsyncResult.isSuccess(result)) launch(result.value);
      });
      return;
    }
    Dialog.alert(phoneRunTargetLabel(target), "This dev server is already shared.", [
      { text: "Open on phone", onPress: () => launch(target) },
      {
        text: "Stop sharing",
        style: "destructive",
        onPress: () => void close({ environmentId, input: { port: target.port } }),
      },
      { text: "Cancel", style: "cancel" },
    ]);
  };

  const offerInstall = (ready: PhoneRunBuild) => {
    if (environmentId === null || buildInput === null) return;
    Dialog.alert(
      ready.name ?? "Native build",
      `A standalone build with its JavaScript embedded. ${SHARED_NOTE} Stop sharing, then build again to pick up new changes.`,
      [
        { text: "Install", onPress: () => openUrl("Installer", ready.installUrl) },
        {
          text: "Stop sharing",
          style: "destructive",
          onPress: () => void closeBuild({ environmentId, input: buildInput }),
        },
        { text: "Cancel", style: "cancel" },
      ],
    );
  };

  const startBuild = () => {
    if (environmentId === null || buildInput === null) return;
    Dialog.alert(
      "Building native app",
      "This takes a few minutes. The build keeps going if you leave; choose Run on this phone again to check on it.",
    );
    void build({ environmentId, input: buildInput }).then((result) => {
      if (AsyncResult.isSuccess(result)) offerInstall(result.value);
    });
  };

  return async () => {
    if (environmentId === null) return;
    const result = await list({ environmentId, input: {} });
    if (!AsyncResult.isSuccess(result)) return;
    const { targets } = result.value;
    const ready = result.value.builds.find(
      (candidate) => candidate.cwd === cwd && candidate.platform === platform,
    );
    if (ready) {
      offerInstall(ready);
      return;
    }
    const [first, second] = targets;
    const nativeButton = buildInput === null ? [] : [{ text: "Native build", onPress: startBuild }];
    if (first === undefined) {
      Dialog.alert(
        "Run on this phone",
        "No Metro dev server is running. Build a standalone native app, or start Metro (for example `npx expo start`) in a terminal for live reload.",
        [...nativeButton, { text: "Cancel", style: "cancel" as const }],
      );
      return;
    }
    // Android dialogs show three buttons: two choices and Cancel.
    const choices = nativeButton.length > 0 || second === undefined ? [first] : [first, second];
    Dialog.alert("Run on this phone", "Run live from Metro, or install a standalone build.", [
      ...choices.map((target) => ({
        text: `Live: ${phoneRunTargetLabel(target)}`,
        onPress: () => chooseTarget(target),
      })),
      ...nativeButton,
      { text: "Cancel", style: "cancel" as const },
    ]);
  };
}
