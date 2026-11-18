import { describe, expect, it } from "vite-plus/test";

import { phoneRunLinks } from "./phoneRunLinks";

const target = {
  port: 8081,
  name: "Demo",
  scheme: "demo-dev",
  publicUrl: "https://quiet-river.trycloudflare.com",
};

describe("phoneRunLinks", () => {
  it("opens the development build with the tunnel as its server, then Expo Go", () => {
    expect(phoneRunLinks(target)).toEqual([
      {
        label: "Development build",
        url: "demo-dev://expo-development-client/?url=https%3A%2F%2Fquiet-river.trycloudflare.com",
      },
      { label: "Expo Go", url: "exps://quiet-river.trycloudflare.com" },
    ]);
  });

  it("offers only Expo Go to an app without a scheme, and nothing before a tunnel opens", () => {
    expect(phoneRunLinks({ ...target, scheme: null }).map((link) => link.label)).toEqual([
      "Expo Go",
    ]);
    expect(phoneRunLinks({ ...target, publicUrl: null })).toEqual([]);
  });
});
