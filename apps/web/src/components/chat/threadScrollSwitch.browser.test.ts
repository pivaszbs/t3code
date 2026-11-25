import { describe, expect, it } from "vite-plus/test";

import { hasScrollableAncestorInDirection } from "./threadScrollSwitch.logic";

describe("hasScrollableAncestorInDirection", () => {
  it("detects scrollable x/y ancestors only when room remains in the wheel direction", () => {
    const boundary = document.createElement("div");
    const scroller = document.createElement("div");
    scroller.style.cssText = "width: 100px; height: 80px; overflow-x: auto; overflow-y: auto;";
    const child = document.createElement("div");
    child.style.cssText = "width: 300px; height: 240px;";
    scroller.append(child);
    boundary.append(scroller);
    document.body.append(boundary);

    try {
      scroller.scrollLeft = 0;
      scroller.scrollTop = 0;
      expect(hasScrollableAncestorInDirection(child, boundary, "x", 20)).toBe(true);
      expect(hasScrollableAncestorInDirection(child, boundary, "x", -20)).toBe(false);
      expect(hasScrollableAncestorInDirection(child, boundary, "y", 20)).toBe(true);
      expect(hasScrollableAncestorInDirection(child, boundary, "y", -20)).toBe(false);

      scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth;
      scroller.scrollTop = scroller.scrollHeight - scroller.clientHeight;
      expect(hasScrollableAncestorInDirection(child, boundary, "x", 20)).toBe(false);
      expect(hasScrollableAncestorInDirection(child, boundary, "x", -20)).toBe(true);
      expect(hasScrollableAncestorInDirection(child, boundary, "y", 20)).toBe(false);
      expect(hasScrollableAncestorInDirection(child, boundary, "y", -20)).toBe(true);
    } finally {
      boundary.remove();
    }
  });

  it("ignores wheels originating inside inputs, editors, terminals, and dialogs", () => {
    const boundary = document.createElement("div");
    const textarea = document.createElement("textarea");
    const editor = document.createElement("div");
    editor.className = "cm-editor";
    const editorInner = document.createElement("span");
    editor.append(editorInner);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    const dialogInner = document.createElement("div");
    dialog.append(dialogInner);
    boundary.append(textarea, editor, dialog);
    document.body.append(boundary);

    try {
      expect(hasScrollableAncestorInDirection(textarea, boundary, "x", 10)).toBe(true);
      expect(hasScrollableAncestorInDirection(editorInner, boundary, "y", 10)).toBe(true);
      expect(hasScrollableAncestorInDirection(dialogInner, boundary, "x", -10)).toBe(true);
    } finally {
      boundary.remove();
    }
  });
});
