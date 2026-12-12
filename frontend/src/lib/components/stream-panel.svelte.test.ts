// @vitest-environment jsdom
/** Mounted panel coverage using the shared visibility store and real chart wrapper. */
import { flushSync, mount, unmount } from "svelte";
import { get } from "svelte/store";
import type uPlot from "uplot";
import type { AlignedData, Options } from "uplot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { channelVisibility } from "$lib/stores/channel-visibility";
import type { StreamHistory } from "$lib/stores/streams";
import { channelColor, GRAYSCALE_COLOR } from "$lib/stream-colors";

import StreamPanel from "./stream-panel.svelte";

type FakeChart = {
  options: Options;
  data: AlignedData;
  target: HTMLElement;
  over: HTMLElement;
  cursor: {
    drag: { x: boolean; setScale: boolean };
    bind: uPlot.Cursor.Bind;
    event?: MouseEvent;
  };
  scales: { x: { ori: number; min: number; max: number } };
  select: { left: number; top: number; width: number; height: number };
  posToVal: (position: number) => number;
  setScale: ReturnType<
    typeof vi.fn<(key: string, range: { min: number; max: number }) => void>
  >;
  setData: ReturnType<typeof vi.fn>;
  redraw: ReturnType<typeof vi.fn>;
  setSize: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

const charts = vi.hoisted((): FakeChart[] => []);
vi.mock("uplot/dist/uPlot.min.css", () => ({}));
vi.mock("uplot", () => ({
  default: vi.fn(function (
    this: FakeChart,
    options: Options,
    data: AlignedData,
    target: HTMLElement,
  ) {
    const over = document.createElement("div");
    target.appendChild(over);
    let pending: { min: number; max: number } | undefined;
    let queued = false;
    const queueScale = (range: { min: number; max: number }) => {
      pending = range;
      if (queued) return;
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!pending) return;
        Object.assign(this.scales.x, pending);
        pending = undefined;
      });
    };
    Object.assign(this, {
      options,
      data,
      target,
      over,
      cursor: {
        drag: { x: true, setScale: true, ...options.cursor?.drag },
        bind: {
          mouseup: (
            _self: uPlot,
            _target: HTMLElement,
            handler: uPlot.Cursor.MouseListener,
          ) => handler,
          ...options.cursor?.bind,
        },
      },
      scales: { x: { ori: 0, min: 0, max: 1 } },
      select: { left: 0, top: 0, width: 0, height: 0 },
      posToVal: (position: number) => position,
      setScale: vi.fn((_key: string, range: { min: number; max: number }) =>
        queueScale(range),
      ),
      setData: vi.fn((next: AlignedData, resetScales = true) => {
        this.data = next;
        options.hooks?.setData?.forEach((hook) =>
          hook?.(this as unknown as uPlot),
        );
        if (resetScales)
          queueScale({ min: next[0][0] ?? 0, max: next[0].at(-1) ?? 1 });
      }),
      redraw: vi.fn(),
      setSize: vi.fn(),
      destroy: vi.fn(() => {
        pending = undefined;
        if (dblclick) over.removeEventListener("dblclick", dblclick);
        over.remove();
      }),
    });
    // Like uPlot, bind native reset before init and commit scale bounds later.
    const dblclick = this.cursor.bind.dblclick?.(
      this as unknown as uPlot,
      over,
      (event) => {
        this.cursor.event = event;
        queueScale({
          min: this.data[0][0] ?? 0,
          max: this.data[0].at(-1) ?? 1,
        });
        this.select.width = 0;
        return null;
      },
    );
    if (dblclick) over.addEventListener("dblclick", dblclick);
    options.hooks?.init?.forEach((hook) =>
      hook?.(this as unknown as uPlot, options, data),
    );
    queueScale({ min: data[0][0] ?? 0, max: data[0].at(-1) ?? 1 });
    charts.push(this);
  }),
}));

type FakeObserver = {
  callback: ResizeObserverCallback;
  observe: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};

let observers: FakeObserver[] = [];
const mounted: ReturnType<typeof mount>[] = [];
let nextName = 0;

/** Distinct columns expose selection/index errors; history stays non-reactive. */
function makeHistory(): StreamHistory {
  return {
    category: "numeric",
    channel_labels: ["Alpha", "Beta"],
    timestamps: [10],
    values: [[1.25], [2.5]],
    latest: [1.25, 2.5],
    markers: [],
    sampleCount: 1,
  };
}

/** More than eight total EEG channels default to stacked, regardless of visibility. */
function makeEegHistory(channelCount: number): StreamHistory {
  return {
    ...makeHistory(),
    category: "eeg",
    channel_labels: Array.from(
      { length: channelCount },
      (_, i) => `EEG ${i + 1}`,
    ),
    values: Array.from({ length: channelCount }, (_, i) => [i + 10]),
    latest: Array.from({ length: channelCount }, (_, i) => i + 10),
  };
}

/** Exercise the real wrapper's user-selection boundary, not a component mock. */
function zoom(chart: FakeChart, min = 10, max = 12): void {
  const handler = () => {
    chart.select = { left: min, top: 0, width: max - min, height: 100 };
    chart.options.hooks?.setSelect?.forEach((hook) =>
      hook?.(chart as unknown as uPlot),
    );
    chart.setScale("x", { min, max });
    chart.select.width = 0;
    return null;
  };
  const listener = chart.cursor.bind.mouseup?.(
    chart as unknown as uPlot,
    chart.target,
    handler,
  );
  if (!listener) throw new Error("Missing zoom mouseup binding");
  listener(new MouseEvent("mouseup", { button: 0 }));
  flushSync();
}

function findButton(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
}

/** Reactive outer props deliberately do not deep-proxy the retained history. */
function setup(
  history = makeHistory(),
  name = `panel-${nextName++}`,
  compact = false,
) {
  const props: {
    name: string;
    history: StreamHistory;
    revision: number;
    metadata: { channel_units?: string[]; stream_type?: string };
    compact: boolean;
  } = {
    name,
    history,
    revision: 0,
    metadata: { channel_units: ["µV", "mV"] },
    compact,
  };
  // Property getters expose rune-backed reassignment to Svelte's mount API.
  let current = $state.raw(props);
  const component = mount(StreamPanel, {
    target: document.body,
    props: {
      get name() {
        return current.name;
      },
      get history() {
        return current.history;
      },
      get revision() {
        return current.revision;
      },
      get metadata() {
        return current.metadata;
      },
      get compact() {
        return current.compact;
      },
    },
  });
  mounted.push(component);
  flushSync();
  return {
    component,
    name,
    update(patch: Partial<typeof props>) {
      current = { ...current, ...patch };
      flushSync();
    },
  };
}

/**
 * Finds a channel toggle by part of its accessible name, which numbers the
 * channel and adds its label and unit, such as `Channel 1: Alpha (µV)`.
 */
function checkbox(label: string): HTMLInputElement {
  const element = [
    ...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  ].find((input) => input.getAttribute("aria-label")?.includes(label));
  if (!element) throw new Error(`Missing ${label} checkbox`);
  return element;
}

/** Accessible names of every channel toggle, in layout order. */
function checkboxNames(): (string | null)[] {
  return [
    ...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  ].map((input) => input.getAttribute("aria-label"));
}

function clickButton(text: string): void {
  const button = findButton(text);
  if (!button) throw new Error(`Missing ${text} button`);
  button.click();
  flushSync();
}

/** Clicks an icon button by its accessible name. */
function clickLabelled(label: string): void {
  const button = document.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
  if (!button) throw new Error(`Missing ${label} button`);
  button.click();
  flushSync();
}

/** The EEG stacked-view toggle, if the panel offers one. */
function modeToggle(): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(
    'button[aria-label="Stacked channel view"]',
  );
}

/** The EEG mode the toggle reports, or undefined without a toggle. */
function currentMode(): "stacked" | "overlaid" | undefined {
  const pressed = modeToggle()?.getAttribute("aria-pressed");
  return pressed === undefined || pressed === null
    ? undefined
    : pressed === "true"
      ? "stacked"
      : "overlaid";
}

/** The EEG grayscale toggle's pressed state for each mounted panel. */
function grayscaleStates(): (string | null)[] {
  return [
    ...document.querySelectorAll('button[aria-label="Grayscale traces"]'),
  ].map((button) => button.getAttribute("aria-pressed"));
}

/** Switches EEG mode with the toggle, clicking only when it differs. */
function chooseMode(mode: "stacked" | "overlaid"): void {
  if (currentMode() === mode) return;
  const toggle = modeToggle();
  if (!toggle) throw new Error("Missing stacked view toggle");
  toggle.click();
  flushSync();
}

function amplitudeButton(
  label: "Increase amplitude" | "Decrease amplitude",
): HTMLButtonElement | null {
  return document.querySelector<HTMLButtonElement>(
    `button[aria-label="${label}"]`,
  );
}

function clickAmplitude(
  label: "Increase amplitude" | "Decrease amplitude",
): void {
  const button = amplitudeButton(label);
  if (!button) throw new Error(`Missing ${label} button`);
  button.click();
  flushSync();
}

/** Visible amplitude controls, with whitespace normalized for comparison. */
function amplitudeText(): string | undefined {
  return document
    .querySelector('[aria-label="Stacked amplitude"]')
    ?.textContent?.replace(/\s+/g, " ")
    .trim();
}

/** The stacked lane caption under the chart, whitespace normalized. */
function captionText(): string | undefined {
  return document
    .querySelector(".chart-caption")
    ?.textContent?.replace(/\s+/g, " ")
    .trim();
}

/** A reading's formatted value, without its unit. */
function readingValue(label: string): string | undefined {
  return readingRow(label).querySelector("dd strong")?.textContent?.trim();
}

function readingRow(label: string): HTMLElement {
  const row = [...document.querySelectorAll("dt")].find(
    (item) => item.textContent === label,
  )?.parentElement;
  if (!row) throw new Error(`Missing ${label} reading`);
  return row;
}

function resize(observer: FakeObserver, width: number): void {
  observer.callback(
    [{ contentRect: { width } } as ResizeObserverEntry],
    {} as ResizeObserver,
  );
}

/** Read actual projection callbacks attached through the real chart wrapper. */
function axisValues(chart: FakeChart, axisIndex: number, splits: number[]) {
  const values = chart.options.axes?.[axisIndex].values;
  if (typeof values !== "function") throw new Error("Missing axis formatter");
  return values(chart as unknown as uPlot, splits, axisIndex, 50, 1);
}

/** Stacked positions must keep the same meaning as the detached trace columns. */
function baselineSplits(chart: FakeChart): number[] {
  const splits = chart.options.axes?.[1].splits;
  if (typeof splits !== "function") throw new Error("Missing baseline splits");
  return splits(chart as unknown as uPlot, 1, -10000, 10000, 1, 50);
}

beforeEach(() => {
  charts.length = 0;
  observers = [];
  vi.stubGlobal(
    "ResizeObserver",
    vi.fn(function (this: FakeObserver, callback: ResizeObserverCallback) {
      Object.assign(this, { callback, observe: vi.fn(), disconnect: vi.fn() });
      observers.push(this);
    }),
  );
});

afterEach(async () => {
  for (const component of mounted.splice(0)) await unmount(component);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("stream panel", () => {
  it("keeps inspected traces and axes frozen while readings stay live, then resumes", async () => {
    const h = makeHistory();
    h.timestamps = [10, 11, 12];
    h.values = h.channel_labels.map((_, i) => [i + 10, i + 11, i + 12]);
    h.latest = h.values.map((column) => column.at(-1)!);
    const panel = setup(h);
    const chart = charts[0];
    await Promise.resolve();
    zoom(chart, 10.25, 11.75);
    const snapshot = chart.data;
    const traceValues = snapshot.map((column) => Array.from(column));

    // The entire rolling history expires in place while the inspection holds.
    for (let revision = 1; revision <= 3; revision++) {
      h.timestamps.splice(
        0,
        h.timestamps.length,
        100 * revision,
        100 * revision + 1,
      );
      h.values.forEach((column, i) =>
        column.splice(0, column.length, i, 100 * revision + i),
      );
      h.latest = h.values.map((column) => column.at(-1)!);
      panel.update({ revision });
      await Promise.resolve();
      expect(chart.data).toBe(snapshot);
      expect(chart.data.map((column) => Array.from(column))).toEqual(
        traceValues,
      );
      expect(axisValues(chart, 0, [10, 11, 12])).toEqual(["-2", "-1", "0"]);
      expect(chart.scales.x).toMatchObject({ min: 10.25, max: 11.75 });
      expect(readingValue(h.channel_labels[0])).toBe(`${100 * revision}.0`);
    }
    expect(charts).toHaveLength(1);

    clickButton("Resume live");
    await Promise.resolve();
    expect(findButton("Resume live")).toBeUndefined();
    expect(chart.data[0]).toEqual(h.timestamps);
    expect(chart.scales.x).toMatchObject({ min: 300, max: 301 });
    expect(axisValues(chart, 0, [300, 301])).toEqual(["-1", "0"]);
    h.timestamps.push(302);
    h.values.forEach((column) => column.push(400));
    panel.update({ revision: 4 });
    expect(axisValues(chart, 0, [301, 302])).toEqual(["-1", "0"]);
  });

  it.each([8, 9])(
    "defaults %i total EEG channels at the eight-channel boundary",
    (count) => {
      const h = makeEegHistory(count);
      setup(h);
      const stacked = count > 8;
      expect(currentMode()).toBe(stacked ? "stacked" : "overlaid");
      expect(charts[0].options.axes?.[1].label).toBe(
        stacked ? "channel" : "amplitude",
      );
      if (stacked) expect(charts[0].data[1]).toBeInstanceOf(Float64Array);
      else expect(charts[0].data[1]).toEqual(h.values[0]);
      // The default counts every channel, so hiding one keeps the mode.
      checkbox("Channel 1:").click();
      flushSync();
      expect(currentMode()).toBe(stacked ? "stacked" : "overlaid");
    },
  );

  it("switches EEG modes and remembers each stream's manual choice across switches", () => {
    const large = makeEegHistory(9);
    const small = makeEegHistory(8);
    const panel = setup(large);
    const otherName = `eeg-${nextName++}`;
    chooseMode("overlaid");
    expect(charts.at(-1)?.data[1]).toEqual(large.values[0]);
    panel.update({ name: otherName, history: small });
    expect(currentMode()).toBe("overlaid");
    chooseMode("stacked");
    expect(charts.at(-1)?.options.axes?.[1].label).toBe("channel");
    panel.update({ name: panel.name, history: large });
    expect(currentMode()).toBe("overlaid");
    expect(charts.at(-1)?.data[1]).toEqual(large.values[0]);
    panel.update({ name: otherName, history: small });
    expect(currentMode()).toBe("stacked");
    expect(charts.at(-1)?.data[1]).not.toBe(small.values[0]);
  });

  it("draws EEG traces and swatches in one gray while grayscale is on", () => {
    setup(makeEegHistory(9));
    const colors = Array.from({ length: 9 }, (_, i) => channelColor(i));
    const gray = colors.map(() => GRAYSCALE_COLOR);
    const strokes = () =>
      charts
        .at(-1)
        ?.options.series.slice(1)
        .map((series) => series.stroke);
    const swatches = () =>
      [...document.querySelectorAll<HTMLElement>(".swatch")].map((swatch) =>
        swatch.style.getPropertyValue("--channel-color"),
      );
    expect(grayscaleStates()).toEqual(["false"]);
    expect(strokes()).toEqual(colors);

    clickLabelled("Grayscale traces");
    expect(grayscaleStates()).toEqual(["true"]);
    expect(strokes()).toEqual(gray);
    expect(swatches()).toEqual(gray);
    chooseMode("overlaid");
    expect(strokes()).toEqual(gray);

    clickLabelled("Grayscale traces");
    expect(grayscaleStates()).toEqual(["false"]);
    expect(strokes()).toEqual(colors);
    expect(swatches()).toEqual(colors);
  });

  it("recalculates defaults from changed total layouts but retains an explicit mode", () => {
    const panel = setup(makeEegHistory(8));
    panel.update({ history: makeEegHistory(9), revision: 1 });
    expect(currentMode()).toBe("stacked");
    chooseMode("overlaid");
    panel.update({ history: makeEegHistory(10), revision: 2 });
    expect(currentMode()).toBe("overlaid");
  });

  it("adjusts stacked EEG amplitude per stream without rebuilding the chart", () => {
    const h = makeEegHistory(9);
    h.timestamps = [10, 11];
    h.values = h.channel_labels.map(() => [0, 10]);
    h.latest = h.values.map(() => 10);
    const panel = setup(h);
    const chart = charts[0];
    const spacing = () => baselineSplits(chart)[1];
    // [0, 10] columns deviate by 5, so lanes start 4 * 5 apart.
    expect(spacing()).toBe(20);
    expect(amplitudeText()).toBe("×1 Reset");
    expect(captionText()).toBe("≈ 20 between channels");

    clickAmplitude("Increase amplitude");
    expect(charts).toHaveLength(1);
    expect(spacing()).toBe(10);
    expect(Array.from(chart.data[1])).toEqual([75, 85]);
    expect(amplitudeText()).toContain("×2");
    clickButton("Reset");
    expect(spacing()).toBe(20);
    clickAmplitude("Decrease amplitude");
    expect(spacing()).toBe(40);
    expect(amplitudeText()).toContain("×1/2");

    const other = makeEegHistory(9);
    other.timestamps = [10, 11];
    other.values = other.channel_labels.map(() => [0, 10]);
    panel.update({ name: `eeg-${nextName++}`, history: other });
    expect(amplitudeText()).toContain("×1 ");
    expect(baselineSplits(charts.at(-1)!)[1]).toBe(20);
    panel.update({ name: panel.name, history: h });
    expect(amplitudeText()).toContain("×1/2");
    expect(baselineSplits(charts.at(-1)!)[1]).toBe(40);

    chooseMode("overlaid");
    expect(amplitudeButton("Increase amplitude")).toBeNull();
    expect(amplitudeText()).toBeUndefined();
    expect(captionText()).toBeUndefined();
    expect(charts.at(-1)?.data[1]).toEqual(h.values[0]);
  });

  it("holds settled stacked lanes until Reset refits them and names the filter", () => {
    const h = makeEegHistory(9);
    h.timestamps = [10, 11, 12, 13];
    h.values = h.channel_labels.map(() => [0, 0, 0, 0]);
    const highPassed = h.channel_labels.map(() => [-5, 5, -5, 5]);
    h.highPassed = highPassed;
    const panel = setup(h);
    const chart = charts[0];
    const spacing = () => baselineSplits(chart)[1];
    expect(spacing()).toBe(20);
    expect(amplitudeText()).toBe("×1 Reset");
    expect(captionText()).toBe("≈ 20 between channels · 0.5 Hz high-pass");

    h.timestamps.push(14);
    h.values.forEach((column) => column.push(0));
    highPassed.forEach((column) => column.push(500));
    panel.update({ revision: 1 });
    expect(spacing()).toBe(20);
    clickAmplitude("Increase amplitude");
    expect(spacing()).toBe(10);
    clickButton("Reset");
    expect(charts).toHaveLength(1);
    expect(amplitudeText()).toContain("×1 ");
    expect(spacing()).toBe(4 * Math.sqrt(40020));
  });

  it("bounds stacked amplitude and names a unit shared by visible channels", () => {
    const h = makeEegHistory(9);
    h.timestamps = [10, 11];
    h.values = h.channel_labels.map(() => [0, 10]);
    const panel = setup(h);
    panel.update({
      metadata: { channel_units: Array.from({ length: 9 }, () => "µV") },
    });
    expect(captionText()).toBe("≈ 20 µV between channels");
    // Reset also refits the held lanes, so it stays available at ×1.
    expect(findButton("Reset")?.disabled).toBe(false);
    for (let step = 0; step < 6; step++) clickAmplitude("Increase amplitude");
    expect(amplitudeText()).toContain("×64");
    expect(captionText()).toBe("≈ 0.31 µV between channels");
    expect(amplitudeButton("Increase amplitude")?.disabled).toBe(true);
    for (let step = 0; step < 10; step++) clickAmplitude("Decrease amplitude");
    expect(amplitudeText()).toContain("×1/16");
    expect(amplitudeButton("Decrease amplitude")?.disabled).toBe(true);
    expect(captionText()).toBe("≈ 320 µV between channels");
    panel.update({
      metadata: {
        channel_units: [...Array.from({ length: 8 }, () => "µV"), "mV"],
      },
    });
    expect(captionText()).toBe("≈ 320 between channels");
  });

  it("exposes Resume live only while zoomed and resumes the real wrapper's current data", () => {
    const h = makeEegHistory(9);
    const panel = setup(h);
    expect(findButton("Resume live")).toBeUndefined();
    expect(document.querySelector(".live-pill")).not.toBeNull();
    zoom(charts[0]);
    expect(findButton("Resume live")).toBeDefined();
    expect(document.querySelector(".live-pill")).toBeNull();
    h.timestamps.push(13);
    h.values.forEach((column) => column.push(20));
    panel.update({ revision: 1 });
    expect(charts).toHaveLength(1);
    expect(findButton("Resume live")).toBeDefined();
    clickButton("Resume live");
    expect(findButton("Resume live")).toBeUndefined();
    expect(charts[0].setData.mock.lastCall?.[0][0]).toEqual(h.timestamps);
    // A rebuilt chart, here for a visibility change, starts live.
    zoom(charts[0]);
    checkbox("Channel 1:").click();
    flushSync();
    expect(charts.at(-1)?.options.series).toHaveLength(9);
    expect(findButton("Resume live")).toBeUndefined();
  });

  it.each(["numeric", "marker"] as const)(
    "does not offer EEG modes for %s streams",
    (category) => {
      const h = makeEegHistory(9);
      h.category = category;
      setup(h);
      expect(modeToggle()).toBeNull();
      expect(grayscaleStates()).toEqual([]);
      expect(amplitudeText()).toBeUndefined();
      if (category === "numeric") {
        expect(charts[0].options.axes?.[1].label).toBe("amplitude");
        expect(charts[0].data[1]).toEqual(h.values[0]);
        zoom(charts[0]);
        clickButton("Resume live");
        expect(findButton("Resume live")).toBeUndefined();
      } else expect(charts).toHaveLength(0);
    },
  );

  it("mounts labelled controls, shared colors/units, chart, and latest readings together", () => {
    const h = makeHistory();
    setup(h);
    expect(checkboxNames()).toEqual([
      "Channel 1: Alpha (µV)",
      "Channel 2: Beta (mV)",
    ]);
    expect(
      [...document.querySelectorAll(".channel-grid label")].map((label) =>
        label.textContent?.replace(/\s+/g, " ").trim(),
      ),
    ).toEqual(["Alpha µV", "Beta mV"]);
    expect(checkbox("Alpha").checked).toBe(true);
    expect(checkbox("Alpha").parentElement?.title).toBe(
      "Channel 1: Alpha (µV)",
    );
    const swatch =
      checkbox("Alpha").parentElement?.querySelector<HTMLElement>(".swatch");
    expect(swatch?.style.getPropertyValue("--channel-color")).toBe(
      charts[0].options.series[1].stroke,
    );
    expect(document.querySelector(".channel-toolbar")?.textContent).toContain(
      "2 of 2 visible",
    );
    expect(readingValue("Alpha")).toBe("1.25");
    expect(readingRow("Alpha").querySelector("small")?.textContent).toBe("µV");
    expect(charts[0].data[0]).toEqual(h.timestamps);
    expect(charts[0].data[1]).toEqual(h.values[0]);
    expect(charts[0].data[0]).not.toBe(h.timestamps);
    expect(charts[0].data[1]).not.toBe(h.values[0]);
  });

  it("uniquely numbers blank and duplicate labels and filters by original channel index", () => {
    const h = makeHistory();
    const labels = ["", " \t ", "Fp1", "Fp1"];
    h.channel_labels = [...labels];
    h.values = [[1], [2], [3], [4]];
    h.latest = [1, 2, 3, 4];
    const panel = setup(h);
    panel.update({ metadata: { channel_units: labels.map(() => "µV") } });

    const names = checkboxNames();
    expect(names).toEqual([
      "Channel 1 (µV)",
      "Channel 2 (µV)",
      "Channel 3: Fp1 (µV)",
      "Channel 4: Fp1 (µV)",
    ]);
    expect(new Set(names).size).toBe(4);
    const originalColors = charts[0].options.series.map(
      (series) => series.stroke,
    );
    expect(
      charts[0].options.series.slice(1).map((series) => series.label),
    ).toEqual(labels);

    checkbox("Channel 1").click();
    flushSync();
    checkbox("Channel 3: Fp1").click();
    flushSync();
    expect(get(channelVisibility)[panel.name]?.visibleIndices).toEqual([1, 3]);
    expect(charts.at(-1)?.data[1]).toEqual(h.values[1]);
    expect(charts.at(-1)?.data[2]).toEqual(h.values[3]);
    expect(charts.at(-1)?.options.series[2].stroke).toBe(originalColors[4]);

    checkbox("Channel 4: Fp1").click();
    flushSync();
    expect(get(channelVisibility)[panel.name]?.visibleIndices).toEqual([1]);
    checkbox("Channel 3: Fp1").click();
    flushSync();
    expect(get(channelVisibility)[panel.name]?.visibleIndices).toEqual([1, 2]);
    expect(charts.at(-1)?.data[1]).toEqual(h.values[1]);
    expect(charts.at(-1)?.data[2]).toEqual(h.values[2]);
    expect(charts.at(-1)?.options.series[2].stroke).toBe(originalColors[3]);
    expect(checkbox("Channel 4: Fp1").checked).toBe(false);
    expect(h.channel_labels).toEqual(labels);
    // Blank labels are shown numbered; duplicates rely on the toggle's name.
    expect(
      [...document.querySelectorAll("dt")].map((item) => item.textContent),
    ).toEqual(["Channel 1", "Channel 2", "Fp1", "Fp1"]);
  });

  it("updates the actual shared store/chart and dims rather than removes hidden readings", () => {
    const { name } = setup();
    checkbox("Alpha").click();
    flushSync();
    expect(get(channelVisibility)[name]?.visibleIndices).toEqual([1]);
    expect(charts.at(-1)?.options.series.map((series) => series.label)).toEqual(
      [`${name} time (s)`, "Beta"],
    );
    expect(readingRow("Alpha").classList.contains("muted")).toBe(true);
    expect(checkbox("Alpha").parentElement?.classList.contains("active")).toBe(
      false,
    );
    expect(readingValue("Alpha")).toBe("1.25");
    expect(readingRow("Alpha").textContent).toContain("µV");
    expect(document.querySelector(".channel-toolbar")?.textContent).toContain(
      "1 of 2 visible",
    );
    channelVisibility.setVisible(name, 0, true);
    flushSync();
    expect(checkbox("Alpha").checked).toBe(true);
    expect(readingRow("Alpha").classList.contains("muted")).toBe(false);
    expect(checkbox("Alpha").parentElement?.classList.contains("active")).toBe(
      true,
    );
  });

  it("uses Show all/Hide all without mounting an invalid zero-series chart", () => {
    const { name } = setup();
    clickLabelled("Hide all channels");
    expect(get(channelVisibility)[name]?.visibleIndices).toEqual([]);
    expect(document.body.textContent).toContain("All channels hidden");
    expect(charts).toHaveLength(1);
    expect(charts[0].destroy).toHaveBeenCalledOnce();
    expect(observers[0].disconnect).toHaveBeenCalledOnce();
    expect(readingRow("Beta").classList.contains("muted")).toBe(true);
    clickLabelled("Show all channels");
    expect(get(channelVisibility)[name]?.visibleIndices).toEqual([0, 1]);
    expect(charts).toHaveLength(2);
    expect(charts.every((chart) => chart.options.series.length > 1)).toBe(true);
  });

  it("projects mutable history revisions without rebuilding and retains readings after clear", () => {
    const h = makeHistory();
    const panel = setup(h);
    h.timestamps.push(11);
    h.values[0].push(3);
    h.values[1].push(4);
    h.latest = [3, 4];
    panel.update({ revision: 1 });
    expect(readingValue("Alpha")).toBe("3.00");
    expect(charts).toHaveLength(1);
    expect(charts[0].setData).toHaveBeenCalledTimes(1);
    expect(charts[0].setData.mock.calls[0][0][1]).toEqual(h.values[0]);
    h.timestamps.length = 0;
    h.values.forEach((column) => (column.length = 0));
    panel.update({ revision: 2 });
    expect(charts).toHaveLength(1);
    expect(charts[0].setData).toHaveBeenCalledTimes(2);
    expect(readingValue("Alpha")).toBe("3.00");
    h.latest = [NaN];
    panel.update({ revision: 3, metadata: { channel_units: [] } });
    expect(readingValue("Alpha")).toBe("—");
    expect(readingValue("Beta")).toBe("—");
    expect(document.body.textContent).not.toContain("µV");
    panel.update({
      revision: 4,
      metadata: { channel_units: ["unknown", "unknown"] },
    });
    // The backend's placeholder for an undeclared unit is not shown.
    expect(document.body.textContent).not.toContain("unknown");
    expect(checkboxNames()).toEqual(["Channel 1: Alpha", "Channel 2: Beta"]);
  });

  it("shows newest marker events with channel labels and LSL seconds, never a chart", () => {
    const h = makeHistory();
    h.category = "marker";
    h.markers = [
      { timestamp: 10, value: "old", channelIndex: 0 },
      { timestamp: 12, value: "new", channelIndex: 1 },
      { timestamp: 12, value: "tie", channelIndex: 0 },
    ];
    const panel = setup(h);
    expect(charts).toHaveLength(0);
    expect(observers).toHaveLength(0);
    const items = [...document.querySelectorAll("li")];
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("new"),
      expect.stringContaining("tie"),
      expect.stringContaining("old"),
    ]);
    expect(items[0].querySelector(".marker-channel")?.textContent?.trim()).toBe(
      "Beta",
    );
    const dot = items[0].querySelector<HTMLElement>(".marker-dot");
    const expectedColor = document.createElement("span");
    expectedColor.style.backgroundColor = channelColor(1);
    expect(dot?.style.backgroundColor).toBe(
      expectedColor.style.backgroundColor,
    );
    expect(checkbox("Channel 2: Beta").checked).toBe(true);
    const time = items[0].querySelector("time");
    expect(time?.textContent).toBe("12.000 s");
    expect(time?.title).toBe("LSL timestamp");
    expect(document.querySelector('[aria-label="Latest readings"]')).toBeNull();
    checkbox("Beta").click();
    flushSync();
    expect(document.querySelectorAll("li")).toHaveLength(2);
    h.markers.push({ timestamp: 13, value: "arrived", channelIndex: 0 });
    panel.update({ revision: 1 });
    expect(document.querySelector("li")?.textContent).toContain("arrived");
    clickLabelled("Hide all channels");
    expect(document.body.textContent).toContain("All channels hidden");
    expect(document.querySelectorAll("li")).toHaveLength(0);
    expect(charts).toHaveLength(0);
  });

  it("explains no-channel and no-visible-event states", () => {
    const h = makeHistory();
    h.channel_labels = [];
    h.values = [];
    const panel = setup(h);
    expect(document.body.textContent).toContain("No channels available");
    expect(document.querySelector("input")).toBeNull();
    expect(charts).toHaveLength(0);
    h.channel_labels = ["Marker"];
    h.category = "marker";
    panel.update({ revision: 1 });
    expect(document.body.textContent).toContain(
      "No marker events for visible channels",
    );
    expect(charts).toHaveLength(0);
  });

  it("isolates streams and preserves selections across switches and remounts", async () => {
    const h = makeHistory();
    const panel = setup(h);
    checkbox("Alpha").click();
    flushSync();
    const otherName = `other-${nextName++}`;
    panel.update({ name: otherName });
    expect(checkbox("Alpha").checked).toBe(true);
    checkbox("Beta").click();
    flushSync();
    panel.update({ name: panel.name });
    expect(checkbox("Alpha").checked).toBe(false);
    expect(checkbox("Beta").checked).toBe(true);
    expect(get(channelVisibility)[otherName]?.visibleIndices).toEqual([0]);
    await unmount(panel.component);
    mounted.splice(mounted.indexOf(panel.component), 1);
    setup(h, panel.name);
    expect(checkbox("Alpha").checked).toBe(false);
    expect(checkbox("Beta").checked).toBe(true);
  });

  it("resets only a changed ordered layout and keeps other stream updates isolated", () => {
    const h = makeHistory();
    const panel = setup(h);
    checkbox("Alpha").click();
    flushSync();
    const before = charts.length;
    channelVisibility.syncLayout(`unrelated-${nextName++}`, ["Other"]);
    flushSync();
    expect(charts).toHaveLength(before);
    expect(charts.at(-1)?.setData).not.toHaveBeenCalled();
    h.channel_labels = ["Beta", "Alpha"];
    panel.update({ revision: 1 });
    expect(get(channelVisibility)[panel.name]?.visibleIndices).toEqual([0, 1]);
    expect(checkbox("Alpha").checked).toBe(true);
    expect(
      charts
        .at(-1)
        ?.options.series.slice(1)
        .map((series) => series.label),
    ).toEqual(["Beta", "Alpha"]);
    checkbox("Alpha").click();
    flushSync();
    panel.update({
      history: { ...h, channel_labels: ["Beta", "Alpha"] },
      revision: 2,
    });
    expect(checkbox("Alpha").checked).toBe(false);
    h.channel_labels = ["Only"];
    h.values = [[9]];
    panel.update({ history: h, revision: 3 });
    expect(get(channelVisibility)[panel.name]?.visibleIndices).toEqual([0]);
    expect(checkbox("Only").checked).toBe(true);
  });

  it("describes the stream's type, channel count, and measured rate", () => {
    const h = makeHistory();
    const panel = setup(h);
    const description = () =>
      document.querySelector<HTMLElement>('[data-slot="card-description"]');
    // One row spans no time, so no rate is measured yet.
    expect(description()?.textContent?.trim()).toBe("2 channels");
    expect(description()?.title).toBe("");
    h.timestamps = [10, 10.25, 10.5, 10.75, 11];
    h.values = h.values.map(() => [1, 2, 3, 4, 5]);
    h.nominalSrate = 5;
    panel.update({
      revision: 1,
      metadata: { stream_type: "Gaze", channel_units: ["px", "px"] },
    });
    expect(description()?.textContent?.trim()).toBe("Gaze · 2 channels · 4 Hz");
    expect(description()?.title).toBe(
      "Rate measured over the last 10 s; 5 Hz declared",
    );
    expect(document.querySelector(".stream-icon .lucide-eye")).not.toBeNull();
    h.timestamps = Array.from({ length: 301 }, (_, i) => 10 + i / 300);
    h.values = h.values.map(() => h.timestamps.map(() => 0));
    h.nominalSrate = 0;
    panel.update({ revision: 2 });
    expect(description()?.textContent?.trim()).toBe(
      "Gaze · 2 channels · 300 Hz",
    );
    expect(description()?.title).toBe("Rate measured over the last 10 s");
  });

  it("renders a compact overview card without readings", () => {
    setup(makeHistory(), `compact-${nextName++}`, true);
    expect(
      document.querySelector('[data-slot="card"]')?.getAttribute("data-size"),
    ).toBe("sm");
    expect(document.querySelector('[aria-label="Latest readings"]')).toBeNull();
    expect(
      document.querySelector(".channel-grid")?.classList.contains("compact"),
    ).toBe(true);
    // Only the overview caps a tall chart's shell and scrolls it in place.
    expect(
      document.querySelector(".chart-shell")?.classList.contains("compact"),
    ).toBe(true);
    expect(charts[0].options.height).toBe(260);
    expect(checkbox("Alpha").checked).toBe(true);
  });

  it("shares a stream's display choices between its overview and focused panels", () => {
    const h = makeEegHistory(9);
    h.timestamps = [10, 11];
    h.values = h.channel_labels.map(() => [0, 10]);
    const focused = setup(h);
    setup(h, focused.name, true);
    const toggles = () =>
      [
        ...document.querySelectorAll(
          'button[aria-label="Stacked channel view"]',
        ),
      ].map((button) => button.getAttribute("aria-pressed"));
    const amplitudes = () =>
      [...document.querySelectorAll('[aria-label="Stacked amplitude"]')].map(
        (group) => group.textContent?.replace(/\s+/g, " ").trim(),
      );
    expect(toggles()).toEqual(["true", "true"]);

    clickAmplitude("Increase amplitude");
    expect(amplitudes()).toEqual(["×2 Reset", "×2 Reset"]);
    modeToggle()?.click();
    flushSync();

    expect(toggles()).toEqual(["false", "false"]);
    expect(amplitudes()).toEqual([]);
    expect(
      charts.slice(-2).map((chart) => chart.options.axes?.[1].label),
    ).toEqual(["amplitude", "amplitude"]);

    clickLabelled("Grayscale traces");
    expect(grayscaleStates()).toEqual(["true", "true"]);
    expect(
      charts.slice(-2).map((chart) => chart.options.series[1].stroke),
    ).toEqual([GRAYSCALE_COLOR, GRAYSCALE_COLOR]);
  });

  it("shows a single-channel marker stream's events without channel toggles", () => {
    const h = makeHistory();
    h.category = "marker";
    h.channel_labels = ["Events"];
    h.values = [];
    h.latest = ["go"];
    h.markers = [{ timestamp: 10.5, value: "go", channelIndex: 0 }];
    setup(h);
    expect(document.querySelector(".channel-toolbar")).toBeNull();
    expect(document.querySelector(".channel-grid")).toBeNull();
    const item = document.querySelector("li");
    expect(item?.querySelector(".marker-channel")).toBeNull();
    expect(item?.querySelector("strong")?.textContent?.trim()).toBe("go");
    expect(item?.querySelector("time")?.textContent).toBe("10.500 s");
    expect(document.querySelector(".stream-icon .lucide-tag")).not.toBeNull();
    expect(document.querySelector(".live-pill")).not.toBeNull();
    expect(
      document
        .querySelector('[data-slot="card-description"]')
        ?.textContent?.trim(),
    ).toBe("1 channel");
  });

  it("shows key events as a keyboard without toggles and keeps it after a clear", () => {
    const h = makeHistory();
    h.category = "marker";
    h.channel_labels = ["KeyboardEvent", "Spare"];
    h.values = [];
    h.markers = [
      { timestamp: 1, value: '{"event":"press","key":"k"}', channelIndex: 0 },
    ];
    const panel = setup(h);
    const keyboard = () =>
      document.querySelector('svg[role="img"][aria-label="Keyboard"]');
    expect(keyboard()).not.toBeNull();
    expect(document.querySelector('[aria-label="Marker events"]')).toBeNull();
    expect(document.querySelector(".channel-toolbar")).toBeNull();
    expect(document.querySelector('g.key[data-key="k"].held')).not.toBeNull();
    expect(charts).toHaveLength(0);

    h.markers.length = 0;
    panel.update({ revision: 1 });
    expect(keyboard()).not.toBeNull();
    expect(document.querySelector(".held")).toBeNull();
    expect(document.querySelector("figcaption")?.textContent).toContain(
      "No keys held",
    );
  });

  it("keeps responsive sizing and cleans every chart/observer after switches and unmount", async () => {
    const subscribe = channelVisibility.subscribe;
    const subscriptions: ReturnType<typeof vi.fn>[] = [];
    vi.spyOn(channelVisibility, "subscribe").mockImplementation(
      (run, invalidate) => {
        const stop = vi.fn(subscribe(run, invalidate));
        subscriptions.push(stop);
        return stop;
      },
    );
    const panel = setup();
    const host = charts[0].target;
    expect(host.classList.contains("min-w-0")).toBe(true);
    expect(host.parentElement?.classList.contains("chart-shell")).toBe(true);
    expect(host.parentElement?.classList.contains("compact")).toBe(false);
    resize(observers[0], 1024);
    resize(observers[0], 100);
    expect(charts[0].setSize.mock.calls).toEqual([
      [{ width: 1024, height: 450 }],
      [{ width: 240, height: 450 }],
    ]);
    checkbox("Alpha").click();
    flushSync();
    panel.update({ name: `cleanup-${nextName++}` });
    const marker = makeHistory();
    marker.category = "marker";
    panel.update({ history: marker, revision: 1 });
    await unmount(panel.component);
    mounted.splice(mounted.indexOf(panel.component), 1);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]).toHaveBeenCalledOnce();
    charts.forEach((chart) => expect(chart.destroy).toHaveBeenCalledOnce());
    observers.forEach((observer) =>
      expect(observer.disconnect).toHaveBeenCalledOnce(),
    );
    charts.forEach((chart) => chart.setSize.mockClear());
    observers.forEach((observer) => resize(observer, 900));
    channelVisibility.setAllVisible(panel.name, false);
    panel.update({ history: makeHistory(), revision: 2 });
    charts.forEach((chart) => expect(chart.setSize).not.toHaveBeenCalled());
    expect(document.querySelector("input")).toBeNull();
  });
});
