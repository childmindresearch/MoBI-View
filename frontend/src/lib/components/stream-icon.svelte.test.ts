// @vitest-environment jsdom
/** The icon shown for each kind of stream. */
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it } from "vitest";

import StreamIcon from "./stream-icon.svelte";

const mounted: ReturnType<typeof mount>[] = [];

afterEach(async () => {
  for (const component of mounted.splice(0)) await unmount(component);
  document.body.innerHTML = "";
});

describe("stream icon", () => {
  it.each([
    [{}, "lucide-circle-dashed"],
    [{ category: "eeg", streamType: "Gaze" }, "lucide-activity"],
    [{ category: "marker", streamType: "Gaze" }, "lucide-tag"],
    [{ category: "numeric", streamType: "Gaze" }, "lucide-eye"],
    [{ category: "numeric", streamType: "EyeTracker" }, "lucide-eye"],
    [{ category: "numeric", streamType: "physio" }, "lucide-heart-pulse"],
    [{ category: "numeric", streamType: "MoCap" }, "lucide-radio"],
    [{ category: "numeric" }, "lucide-radio"],
  ] as const)("shows %j as %s", (props, icon) => {
    mounted.push(mount(StreamIcon, { target: document.body, props }));
    flushSync();

    const icons = document.querySelectorAll("svg");
    expect(icons).toHaveLength(1);
    expect(icons[0].classList.contains(icon)).toBe(true);
  });
});
