import type { PhoneRunTarget } from "@t3tools/contracts/phoneRun";
import { msg, mSource } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

export interface PhoneRunLink {
  readonly label: string;
  readonly url: string;
}

/** Ways this phone can open a tunneled Metro server: its development build first, then Expo Go. */
export function phoneRunLinks(
  target: PhoneRunTarget,
  resolve: MessageResolver = mSource,
): ReadonlyArray<PhoneRunLink> {
  if (target.publicUrl === null) return [];
  const origin = new URL(target.publicUrl);
  return [
    ...(target.scheme === null
      ? []
      : [
          {
            label: resolve(msg("Development build")),
            url: `${target.scheme}://expo-development-client/?url=${encodeURIComponent(origin.origin)}`,
          },
        ]),
    // oxlint-disable-next-line t3code/no-untranslated-copy -- Expo Go is a product name
    { label: "Expo Go", url: `exps://${origin.host}` },
  ];
}

export function phoneRunTargetLabel(
  target: PhoneRunTarget,
  resolve: MessageResolver = mSource,
): string {
  return target.name === null
    ? resolve(msg`Metro on port ${{ port: target.port }}`)
    : `${target.name} (:${target.port})`;
}
