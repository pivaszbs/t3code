import type { EnvironmentId, PhoneRunBuild, PhoneRunTarget } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { Linking, Platform } from "react-native";

import * as Dialog from "../../components/ui/Dialog";
import { previewEnvironment } from "../../state/preview";
import { useAtomCommand } from "../../state/use-atom-command";
import { phoneRunLinks, phoneRunTargetLabel } from "./phoneRunLinks";

/**
 * Runs the thread's app on this phone, either live from a Metro dev server or as a standalone
 * native build. The environment serves both through a public tunnel, so this works over T3 Connect.
 */
export function useRunOnPhone(environmentId: EnvironmentId | null, cwd: string | null) {
  const gt = useGT();
  const m = useMessages();
  const list = useAtomCommand(previewEnvironment.phoneRunList, "dev server list");
  const open = useAtomCommand(previewEnvironment.phoneRunOpen, "run on phone");
  const close = useAtomCommand(previewEnvironment.phoneRunClose, "stop running on phone");
  const build = useAtomCommand(previewEnvironment.phoneRunBuild, "native build");
  const closeBuild = useAtomCommand(previewEnvironment.phoneRunCloseBuild, "stop sharing build");
  const platform = Platform.OS === "ios" || Platform.OS === "android" ? Platform.OS : null;
  const buildInput = cwd === null || platform === null ? null : { cwd, platform };
  const cancel = { text: gt("Cancel"), style: "cancel" as const };

  const openUrl = (label: string, url: string) =>
    void Linking.openURL(url).catch(() =>
      Dialog.alert(
        gt("{app} is not installed", { app: label }),
        gt("Could not open {url}.", { url }),
      ),
    );

  const launch = (target: PhoneRunTarget) => {
    Dialog.alert(
      phoneRunTargetLabel(target, m),
      gt("Served from {url}. Anyone with this address can download it until you stop sharing.", {
        url: target.publicUrl ?? "",
      }),
      [
        ...phoneRunLinks(target, m).map((link) => ({
          text: link.label,
          onPress: () => openUrl(link.label, link.url),
        })),
        cancel,
      ],
    );
  };

  const chooseTarget = (target: PhoneRunTarget) => {
    if (environmentId === null) return;
    if (target.publicUrl === null) {
      void open({ environmentId, input: { port: target.port } }).then((result) => {
        if (AsyncResult.isSuccess(result)) launch(result.value);
      });
      return;
    }
    Dialog.alert(phoneRunTargetLabel(target, m), gt("This dev server is already shared."), [
      { text: gt("Open on phone"), onPress: () => launch(target) },
      {
        text: gt("Stop sharing"),
        style: "destructive",
        onPress: () => void close({ environmentId, input: { port: target.port } }),
      },
      cancel,
    ]);
  };

  const offerInstall = (ready: PhoneRunBuild) => {
    if (environmentId === null || buildInput === null) return;
    Dialog.alert(
      ready.name ?? gt("Native build"),
      gt(
        "A standalone build with its JavaScript embedded. Anyone with this address can download it until you stop sharing. Stop sharing, then build again to pick up new changes.",
      ),
      [
        {
          text: gt("Install"),
          onPress: () => openUrl(gt("Installer"), ready.installUrl),
        },
        {
          text: gt("Stop sharing"),
          style: "destructive",
          onPress: () => void closeBuild({ environmentId, input: buildInput }),
        },
        cancel,
      ],
    );
  };

  const startBuild = () => {
    if (environmentId === null || buildInput === null) return;
    Dialog.alert(
      gt("Building native app"),
      gt(
        "This takes a few minutes. The build keeps going if you leave; choose Run on this phone again to check on it.",
      ),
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
    const nativeButton =
      buildInput === null ? [] : [{ text: gt("Native build"), onPress: startBuild }];
    if (first === undefined) {
      Dialog.alert(
        gt("Run on this phone"),
        gt(
          "No Metro dev server is running. Build a standalone native app, or start Metro (for example `npx expo start`) in a terminal for live reload.",
        ),
        [...nativeButton, cancel],
      );
      return;
    }
    // Android dialogs show three buttons: two choices and Cancel.
    const choices = nativeButton.length > 0 || second === undefined ? [first] : [first, second];
    Dialog.alert(
      gt("Run on this phone"),
      gt("Run live from Metro, or install a standalone build."),
      [
        ...choices.map((target) => ({
          text: gt("Live: {target}", { target: phoneRunTargetLabel(target, m) }),
          onPress: () => chooseTarget(target),
        })),
        ...nativeButton,
        cancel,
      ],
    );
  };
}
