// @vitest-environment jsdom
/** The keyboard drawn for a stream of key presses and releases. */
import { flushSync, mount, unmount } from "svelte";
import { afterEach, describe, expect, it } from "vitest";

import type { StreamMarker } from "$lib/stores/streams";

import { KEY_CAPS } from "./keyboard-view-data";
import KeyboardView from "./keyboard-view.svelte";

const mounted: ReturnType<typeof mount>[] = [];
let nextTimestamp = 0;

/** A keylog-lsl marker, serialized like its `json.dumps` payload. */
function keyMarker(event: "press" | "release", key: string): StreamMarker {
  nextTimestamp += 1;
  return {
    timestamp: nextTimestamp,
    value: JSON.stringify({ event, key, time_unix: 1_760_000_000 }),
    channelIndex: 0,
  };
}

/**
 * Mounts a keyboard over a marker array that tests mutate in place, like the
 * store's retained markers.
 */
function setup(markers: StreamMarker[] = [], compact = false) {
  let revision = $state(0);
  const component = mount(KeyboardView, {
    target: document.body,
    props: {
      markers,
      get revision() {
        return revision;
      },
      compact,
    },
  });
  mounted.push(component);
  flushSync();
  return {
    markers,
    /** Delivers events, as a new store revision would. */
    push(...events: StreamMarker[]) {
      markers.push(...events);
      revision += 1;
      flushSync();
    },
    /** Empties the markers, as Clear does. */
    clear() {
      markers.length = 0;
      revision += 1;
      flushSync();
    },
  };
}

/** Ids of the keys drawn as held, in layout order. */
function heldKeys(): (string | null)[] {
  return [...document.querySelectorAll("g.key.held")].map((key) =>
    key.getAttribute("data-key"),
  );
}

/** A key's flash overlay, if it has flashed since mount. */
function flash(id: string): Element | null {
  return document.querySelector(`g.key[data-key=${JSON.stringify(id)}] .flash`);
}

/** The caption under the keyboard, whitespace normalized. */
function caption(): string | undefined {
  return document
    .querySelector("figcaption")
    ?.textContent?.replace(/\s+/g, " ")
    .trim();
}

afterEach(async () => {
  for (const component of mounted.splice(0)) await unmount(component);
  document.body.innerHTML = "";
});

describe("keyboard view", () => {
  it("draws the labelled layout and names held keys", () => {
    const keyboard = setup([
      keyMarker("press", "shift"),
      keyMarker("press", "A"),
    ]);
    const svg = document.querySelector('svg[role="img"]');
    expect(svg?.getAttribute("aria-label")).toBe("Keyboard");
    expect(document.querySelectorAll("g.key")).toHaveLength(KEY_CAPS.length);
    const shiftR = document.querySelector('g.key[data-key="shift_r"]');
    expect(shiftR?.querySelector("title")?.textContent).toBe("right shift");
    expect(shiftR?.querySelector("text")?.textContent).toBe("shift");
    expect(heldKeys()).toEqual(["a", "shift"]);
    expect(caption()).toBe("Held: shift + A Last key: A");

    keyboard.push(keyMarker("release", "shift"), keyMarker("release", "a"));
    expect(heldKeys()).toEqual([]);
    expect(caption()).toBe("No keys held Last key: A");
  });

  it("flashes only presses that arrive after mount, once per press", () => {
    const keyboard = setup([keyMarker("press", "q")]);
    expect(heldKeys()).toEqual(["q"]);
    expect(document.querySelector(".flash")).toBeNull();

    // A tap whose release arrives in the same frame still flashes.
    keyboard.push(keyMarker("press", "w"), keyMarker("release", "w"));
    const first = flash("w");
    expect(first).not.toBeNull();
    expect(heldKeys()).toEqual(["q"]);

    keyboard.push(keyMarker("release", "q"));
    expect(flash("w")).toBe(first);
    expect(flash("q")).toBeNull();

    keyboard.push(keyMarker("press", "w"));
    expect(flash("w")).not.toBeNull();
    expect(flash("w")).not.toBe(first);
  });

  it("lets every key go when Clear empties the markers", () => {
    const keyboard = setup([keyMarker("press", "ctrl_l")]);
    keyboard.push(keyMarker("press", "\u0001"));
    expect(heldKeys()).toEqual(["a", "ctrl"]);
    expect(caption()).toBe("Held: ctrl + A Last key: ^A");

    keyboard.clear();
    expect(heldKeys()).toEqual([]);
    expect(caption()).toBe("No keys held");
    expect(document.querySelectorAll("g.key")).toHaveLength(KEY_CAPS.length);
  });

  it("shows keys the layout lacks only as the last key", () => {
    setup([keyMarker("press", "media_play_pause")], true);
    expect(heldKeys()).toEqual([]);
    expect(caption()).toBe("No keys held Last key: media_play_pause");
    expect(document.querySelector("figure.compact")).not.toBeNull();
  });
});
