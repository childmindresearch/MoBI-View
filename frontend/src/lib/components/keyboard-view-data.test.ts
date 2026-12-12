/** Decoding, key matching, and replay of keylog-lsl keyboard markers. */

import { describe, expect, it } from "vitest";

import type { StreamMarker } from "$lib/stores/streams";

import {
  decodeKeyEvent,
  describeKey,
  hasKeyEvents,
  KEY_CAPS,
  KEYBOARD_HEIGHT,
  KEYBOARD_WIDTH,
  keyName,
  layoutKey,
  readKeyboard,
} from "./keyboard-view-data";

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

/** Presses then releases each key, like a quick tap. */
function taps(...keys: string[]): StreamMarker[] {
  return keys.flatMap((key) => [
    keyMarker("press", key),
    keyMarker("release", key),
  ]);
}

describe("keyboard layout", () => {
  it("draws every key once inside the keyboard without overlaps", () => {
    const ids = KEY_CAPS.map((cap) => cap.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const cap of KEY_CAPS) {
      expect(cap.x).toBeGreaterThanOrEqual(0);
      expect(cap.y).toBeGreaterThanOrEqual(0);
      expect(cap.x + cap.width).toBeLessThanOrEqual(KEYBOARD_WIDTH);
      expect(cap.y + 1).toBeLessThanOrEqual(KEYBOARD_HEIGHT);
    }
    for (const [index, a] of KEY_CAPS.entries()) {
      for (const b of KEY_CAPS.slice(index + 1)) {
        const overlaps =
          a.y === b.y && a.x < b.x + b.width && b.x < a.x + a.width;
        expect(overlaps, `${a.id} overlaps ${b.id}`).toBe(false);
      }
    }
  });

  it("fills each main-block row to the same width", () => {
    const mainRows = new Map<number, number>();
    for (const cap of KEY_CAPS) {
      if (cap.y === 0 || cap.x >= 15) continue;
      mainRows.set(cap.y, (mainRows.get(cap.y) ?? 0) + cap.width);
    }
    expect([...mainRows.values()]).toEqual([15, 15, 15, 15, 15]);
  });

  it("names keys for captions", () => {
    expect(keyName("a")).toBe("A");
    expect(keyName("shift_r")).toBe("right shift");
    expect(keyName("space")).toBe("space");
    expect(keyName("unknown")).toBe("unknown");
  });
});

describe("decodeKeyEvent", () => {
  it("decodes keylog-lsl presses and releases", () => {
    expect(
      decodeKeyEvent('{"event":"press","key":"a","time_unix":1.5}'),
    ).toEqual({ event: "press", key: "a" });
    expect(decodeKeyEvent(' {"event": "release", "key": "shift_r"}')).toEqual({
      event: "release",
      key: "shift_r",
    });
  });

  it.each([
    ["a number", 3],
    ["plain text", "press a"],
    ["invalid JSON", '{"event":"press",'],
    ["an array", '[{"event":"press","key":"a"}]'],
    ["JSON null", "null"],
    ["another event", '{"event":"hold","key":"a"}'],
    ["a missing key", '{"event":"press"}'],
    ["an empty key", '{"event":"press","key":""}'],
    ["a numeric key", '{"event":"press","key":65}'],
  ])("rejects %s", (_case, value) => {
    expect(decodeKeyEvent(value)).toBeUndefined();
  });

  it("finds streams that send key events", () => {
    const plain = { timestamp: 1, value: "trial start", channelIndex: 0 };
    expect(hasKeyEvents([])).toBe(false);
    expect(hasKeyEvents([plain])).toBe(false);
    expect(hasKeyEvents([plain, keyMarker("release", "a")])).toBe(true);
  });
});

describe("layoutKey", () => {
  it.each([
    ["a", "a"],
    ["A", "a"],
    ["7", "7"],
    ["&", "7"],
    ["~", "`"],
    ['"', "'"],
    ["?", "/"],
    ["|", "\\"],
    ["f12", "f12"],
    ["F5", "f5"],
    ["enter", "enter"],
    ["page_down", "page_down"],
    ["space", "space"],
    [" ", "space"],
    ["shift", "shift"],
    ["shift_l", "shift"],
    ["shift_r", "shift_r"],
    ["ctrl_l", "ctrl"],
    ["alt_l", "alt"],
    ["alt_gr", "alt_r"],
    ["cmd", "cmd"],
    ["cmd_l", "cmd"],
    ["cmd_r", "cmd_r"],
  ])("matches %j to %j", (key, id) => {
    expect(layoutKey(key)).toBe(id);
  });

  it.each([
    "å",
    "media_volume_up",
    "f13",
    "num_lock",
    "menu",
    "<65>",
    "\u0003",
    "constructor",
  ])("leaves %j unmatched", (key) => {
    expect(layoutKey(key)).toBeUndefined();
  });

  it("matches control characters only while ctrl is held", () => {
    expect(layoutKey("\u0001", true)).toBe("a");
    expect(layoutKey("\u001a", true)).toBe("z");
    expect(layoutKey("\u001b", true)).toBe("[");
    expect(layoutKey("\u001f", true)).toBe("-");
    expect(layoutKey("\u0000", true)).toBeUndefined();
    expect(layoutKey("\u0001")).toBeUndefined();
    expect(layoutKey("a", true)).toBe("a");
  });
});

describe("readKeyboard", () => {
  it("holds a key from its press until its release", () => {
    const press = keyMarker("press", "a");
    expect(readKeyboard([press])).toEqual({
      held: new Set(["a"]),
      presses: new Map([["a", press]]),
      lastKey: "a",
    });
    const state = readKeyboard([press, keyMarker("release", "a")]);
    expect(state.held.size).toBe(0);
    expect(state.presses.get("a")).toBe(press);
  });

  it("pairs a shifted press with its unshifted release", () => {
    const state = readKeyboard([
      keyMarker("press", "shift"),
      keyMarker("press", "A"),
      keyMarker("release", "shift"),
      keyMarker("release", "a"),
    ]);
    expect(state.held.size).toBe(0);
    expect(state.lastKey).toBe("A");
  });

  it("orders held keys by first press and keeps the newest repeat", () => {
    const repeat = keyMarker("press", "a");
    const state = readKeyboard([
      keyMarker("press", "a"),
      keyMarker("press", "shift_r"),
      repeat,
    ]);
    expect([...state.held]).toEqual(["a", "shift_r"]);
    expect(state.presses.get("a")).toBe(repeat);
  });

  it("reads Windows control characters as keys while ctrl is held", () => {
    const state = readKeyboard([
      keyMarker("press", "ctrl_l"),
      keyMarker("press", "\u0003"),
    ]);
    expect([...state.held]).toEqual(["ctrl", "c"]);
    expect(state.lastKey).toBe("\u0003");
    const released = readKeyboard([
      ...taps("ctrl_r"),
      keyMarker("press", "\u0003"),
    ]);
    expect(released.held.size).toBe(0);
  });

  it("reports unmatched presses only as the newest key", () => {
    const state = readKeyboard([
      keyMarker("press", "b"),
      keyMarker("press", "media_volume_up"),
      keyMarker("release", "media_volume_up"),
    ]);
    expect([...state.held]).toEqual(["b"]);
    expect([...state.presses.keys()]).toEqual(["b"]);
    expect(state.lastKey).toBe("media_volume_up");
  });

  it("ignores releases without presses and markers that are not key events", () => {
    const state = readKeyboard([
      keyMarker("release", "q"),
      { timestamp: 1, value: "trial start", channelIndex: 0 },
      { timestamp: 2, value: 4, channelIndex: 0 },
    ]);
    expect(state).toEqual({
      held: new Set(),
      presses: new Map(),
      lastKey: undefined,
    });
  });

  it("decodes each marker once and replays the same result", () => {
    const markers = [...taps("h", "i"), keyMarker("press", "shift")];
    const first = readKeyboard(markers);
    const second = readKeyboard(markers);
    expect(second).toEqual(first);
    expect(second.presses.get("h")).toBe(markers[0]);
  });
});

describe("describeKey", () => {
  it.each([
    ["a", "a"],
    ["shift_r", "shift_r"],
    [" ", "space"],
    ["\u0001", "^A"],
    ["\u001b", "^["],
    ["\u007f", "^?"],
    ["å", "å"],
  ])("shows %j as %j", (key, text) => {
    expect(describeKey(key)).toBe(text);
  });
});
