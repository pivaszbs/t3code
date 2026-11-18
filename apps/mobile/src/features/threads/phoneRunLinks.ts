import type { PhoneRunTarget } from "@t3tools/contracts";

export interface PhoneRunLink {
  readonly label: string;
  readonly url: string;
}

/** Ways this phone can open a tunneled Metro server: its development build first, then Expo Go. */
export function phoneRunLinks(target: PhoneRunTarget): ReadonlyArray<PhoneRunLink> {
  if (target.publicUrl === null) return [];
  const origin = new URL(target.publicUrl);
  return [
    ...(target.scheme === null
      ? []
      : [
          {
            label: "Development build",
            url: `${target.scheme}://expo-development-client/?url=${encodeURIComponent(origin.origin)}`,
          },
        ]),
    { label: "Expo Go", url: `exps://${origin.host}` },
  ];
}

export function phoneRunTargetLabel(target: PhoneRunTarget): string {
  return target.name === null ? `Metro on port ${target.port}` : `${target.name} (:${target.port})`;
}
