/**
 * Keyboard projections for marker streams of key presses and releases, such
 * as the `KeyboardEvents` stream that keylog-lsl publishes.
 *
 * Each marker is JSON like `{"event":"press","key":"a","time_unix":...}`. Its
 * key is the character typed, so shift turns `a` into `A`, or a pynput key
 * name such as `shift_r`, `space`, or `f5`. Keys are matched by character, so
 * on another layout a key lights where its character sits on US QWERTY.
 */

import type { SampleValue } from "$lib/protocol";
import type { StreamMarker } from "$lib/stores/streams";

/** A key press or release decoded from a marker. */
export interface KeyEvent {
  event: "press" | "release";
  /** The key as sent: the character typed or a pynput key name. */
  key: string;
}

/** One key of the drawn keyboard, positioned in key widths (1 = a letter). */
export interface KeyCap {
  /** The key's unshifted character or pynput name, such as `shift_r`. */
  id: string;
  /** Text printed on the key; empty for the space bar. */
  label: string;
  /** Readable name for captions and tooltips, such as `right shift`. */
  name: string;
  x: number;
  y: number;
  width: number;
}

/** What a keyboard stream's retained markers say about its keys. */
export interface KeyboardState {
  /** Held keys' ids, in the order they were pressed. */
  held: ReadonlySet<string>;
  /** Each key's newest press; a different marker means a new press. */
  presses: ReadonlyMap<string, StreamMarker>;
  /** The newest press as sent, including keys the layout lacks. */
  lastKey: string | undefined;
}

/** The main block starts below the function row, after a quarter-key gap. */
const MAIN_TOP = 1.25;

/** Navigation keys start a quarter key right of the 15-key-wide main block. */
const NAV_LEFT = 15.25;

/** Width of the drawn keyboard, in key widths. */
export const KEYBOARD_WIDTH = NAV_LEFT + 3;

/** Height of the drawn keyboard, in key heights. */
export const KEYBOARD_HEIGHT = MAIN_TOP + 5;

/** A key's id, label, width (default 1), and name (default its label). */
type KeySpec = readonly [
  id: string,
  label: string,
  width?: number,
  name?: string,
];

/**
 * Places keys side by side, left to right.
 *
 * @param x - Left edge of the first key.
 * @param y - Top edge of the row.
 * @param specs - The keys, in order.
 * @returns The row's key caps.
 */
function row(x: number, y: number, specs: readonly KeySpec[]): KeyCap[] {
  let left = x;
  return specs.map(([id, label, width = 1, name = label]) => {
    const cap = { id, label, name, x: left, y, width };
    left += width;
    return cap;
  });
}

/**
 * Specifies one key per character, labelled as printed on a keyboard.
 *
 * @param characters - Unshifted characters, in key order.
 * @returns A spec per character.
 */
function characterKeys(characters: string): KeySpec[] {
  return [...characters].map((character) => [
    character,
    character.toUpperCase(),
  ]);
}

/**
 * Specifies a run of function keys.
 *
 * @param first - Number of the first key.
 * @param last - Number of the last key.
 * @returns A spec per key, such as `f5` labelled `F5`.
 */
function functionKeys(first: number, last: number): KeySpec[] {
  return Array.from({ length: last - first + 1 }, (_, index) => [
    `f${first + index}`,
    `F${first + index}`,
  ]);
}

/**
 * A tenkeyless US QWERTY keyboard. The bottom row follows a Mac (ctrl, alt,
 * cmd), whose command key pynput calls `cmd`; on a PC that is the Windows key.
 */
export const KEY_CAPS: readonly KeyCap[] = [
  ...row(0, 0, [["esc", "esc"]]),
  ...row(2, 0, functionKeys(1, 4)),
  ...row(6.5, 0, functionKeys(5, 8)),
  ...row(11, 0, functionKeys(9, 12)),
  ...row(NAV_LEFT, 0, [
    ["print_screen", "prt sc", 1, "print screen"],
    ["scroll_lock", "scr lk", 1, "scroll lock"],
    ["pause", "pause"],
  ]),
  ...row(0, MAIN_TOP, [
    ...characterKeys("`1234567890-="),
    ["backspace", "backspace", 2],
  ]),
  ...row(0, MAIN_TOP + 1, [
    ["tab", "tab", 1.5],
    ...characterKeys("qwertyuiop[]"),
    ["\\", "\\", 1.5],
  ]),
  ...row(0, MAIN_TOP + 2, [
    ["caps_lock", "caps lock", 1.75],
    ...characterKeys("asdfghjkl;'"),
    ["enter", "enter", 2.25],
  ]),
  ...row(0, MAIN_TOP + 3, [
    ["shift", "shift", 2.25],
    ...characterKeys("zxcvbnm,./"),
    ["shift_r", "shift", 2.75, "right shift"],
  ]),
  ...row(0, MAIN_TOP + 4, [
    ["ctrl", "ctrl", 1.5],
    ["alt", "alt", 1.25],
    ["cmd", "cmd", 1.5],
    ["space", "", 6.5, "space"],
    ["cmd_r", "cmd", 1.5, "right cmd"],
    ["alt_r", "alt", 1.25, "right alt"],
    ["ctrl_r", "ctrl", 1.5, "right ctrl"],
  ]),
  ...row(NAV_LEFT, MAIN_TOP, [
    ["insert", "ins", 1, "insert"],
    ["home", "home"],
    ["page_up", "pg up", 1, "page up"],
  ]),
  ...row(NAV_LEFT, MAIN_TOP + 1, [
    ["delete", "del", 1, "delete"],
    ["end", "end"],
    ["page_down", "pg dn", 1, "page down"],
  ]),
  ...row(NAV_LEFT + 1, MAIN_TOP + 3, [["up", "↑", 1, "up"]]),
  ...row(NAV_LEFT, MAIN_TOP + 4, [
    ["left", "←", 1, "left"],
    ["down", "↓", 1, "down"],
    ["right", "→", 1, "right"],
  ]),
];

const KEY_NAMES = new Map(KEY_CAPS.map((cap) => [cap.id, cap.name]));

/** Shifted characters of a US keyboard, mapped to their key's character. */
const UNSHIFTED = new Map(
  Object.entries({
    "~": "`",
    "!": "1",
    "@": "2",
    "#": "3",
    $: "4",
    "%": "5",
    "^": "6",
    "&": "7",
    "*": "8",
    "(": "9",
    ")": "0",
    _: "-",
    "+": "=",
    "{": "[",
    "}": "]",
    "|": "\\",
    ":": ";",
    '"': "'",
    "<": ",",
    ">": ".",
    "?": "/",
  }),
);

/** Other pynput names for keys on the layout; unsided modifiers are the left. */
const KEY_ALIASES = new Map(
  Object.entries({
    alt_l: "alt",
    alt_gr: "alt_r",
    cmd_l: "cmd",
    ctrl_l: "ctrl",
    shift_l: "shift",
    " ": "space",
  }),
);

/** Keys typed with ctrl to send the control characters after the letters. */
const CONTROL_SYMBOLS = ["[", "\\", "]", "6", "-"];

/** Decoded key event per marker, so each marker's JSON is parsed once. */
const decodedMarkers = new WeakMap<StreamMarker, KeyEvent | null>();

/**
 * Decodes a keylog-lsl marker.
 *
 * @param value - A marker value.
 * @returns The key event, or undefined unless the value is a JSON object with
 *   an `event` of `press` or `release` and a non-empty `key` string.
 */
export function decodeKeyEvent(value: SampleValue): KeyEvent | undefined {
  if (typeof value !== "string" || !value.trimStart().startsWith("{")) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { event, key } = parsed as Record<string, unknown>;
  if (event !== "press" && event !== "release") return undefined;
  return typeof key === "string" && key !== "" ? { event, key } : undefined;
}

/**
 * Decodes a retained marker, parsing each marker object only once.
 *
 * @param marker - A retained marker.
 * @returns Its key event, if it is one.
 */
function markerKeyEvent(marker: StreamMarker): KeyEvent | undefined {
  let decoded = decodedMarkers.get(marker);
  if (decoded === undefined) {
    decoded = decodeKeyEvent(marker.value) ?? null;
    decodedMarkers.set(marker, decoded);
  }
  return decoded ?? undefined;
}

/**
 * Checks whether a marker stream sends key events.
 *
 * @param markers - The stream's retained markers.
 * @returns True when any of them is a key event.
 */
export function hasKeyEvents(markers: readonly StreamMarker[]): boolean {
  return markers.some((marker) => markerKeyEvent(marker) !== undefined);
}

/**
 * Finds the drawn key for a key as sent.
 *
 * Shifted characters map to their key, so a press sent as `A` pairs with a
 * release sent as `a` after shift was let go. While ctrl is held, control
 * characters map to the key typed with ctrl, as Windows sends ctrl+A as
 * U+0001; without ctrl they stay unmatched, as a Mac sends keypad enter as
 * U+0003.
 *
 * @param key - The key as sent.
 * @param ctrlHeld - Whether a ctrl key is held.
 * @returns The key's id in `KEY_CAPS`, or undefined when the layout lacks it.
 */
export function layoutKey(key: string, ctrlHeld = false): string | undefined {
  const code = key.length === 1 ? key.charCodeAt(0) : 0;
  if (ctrlHeld && code >= 1 && code <= 31) {
    return code <= 26
      ? String.fromCharCode(96 + code)
      : CONTROL_SYMBOLS[code - 27];
  }
  const id = KEY_ALIASES.get(key) ?? UNSHIFTED.get(key) ?? key.toLowerCase();
  return KEY_NAMES.has(id) ? id : undefined;
}

/**
 * Replays a keyboard stream's markers, oldest first, to find its held keys.
 *
 * A press holds its key until a release of the same key; repeated presses
 * from a key held down keep its first place in the order. Markers that are
 * not key events, and keys the layout lacks, are skipped.
 *
 * @param markers - Retained markers in arrival order.
 * @returns The held keys, each key's newest press, and the newest key pressed.
 */
export function readKeyboard(markers: readonly StreamMarker[]): KeyboardState {
  const held = new Set<string>();
  const presses = new Map<string, StreamMarker>();
  let lastKey: string | undefined;
  for (const marker of markers) {
    const keyEvent = markerKeyEvent(marker);
    if (keyEvent === undefined) continue;
    const ctrlHeld = held.has("ctrl") || held.has("ctrl_r");
    const id = layoutKey(keyEvent.key, ctrlHeld);
    if (keyEvent.event === "release") {
      if (id !== undefined) held.delete(id);
      continue;
    }
    lastKey = keyEvent.key;
    if (id === undefined) continue;
    held.add(id);
    presses.set(id, marker);
  }
  return { held, presses, lastKey };
}

/**
 * Names a drawn key for captions.
 *
 * @param id - A key's id in `KEY_CAPS`.
 * @returns Its readable name, such as `right shift`, or the id if unknown.
 */
export function keyName(id: string): string {
  return KEY_NAMES.get(id) ?? id;
}

/**
 * Shows a key as sent in a caption, making invisible characters readable.
 *
 * @param key - The key as sent.
 * @returns `space` for a space, caret notation such as `^A` for a control
 *   character, and the key itself otherwise.
 */
export function describeKey(key: string): string {
  if (key === " ") return "space";
  const code = key.length === 1 ? key.charCodeAt(0) : -1;
  if (code >= 0 && code < 32) return `^${String.fromCharCode(code + 64)}`;
  return code === 127 ? "^?" : key;
}
