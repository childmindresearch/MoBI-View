// @vitest-environment jsdom
/** Mounted panel coverage using the shared visibility store and real chart wrapper. */
import { flushSync, mount, unmount } from "svelte";
import { get } from "svelte/store";
import type { AlignedData, Options } from "uplot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { channelVisibility } from "$lib/stores/channel-visibility";
import type { StreamHistory } from "$lib/stores/streams";

import StreamPanel from "./stream-panel.svelte";

type FakeChart = {
  options: Options;
  data: AlignedData;
  target: HTMLElement;
  setData: ReturnType<typeof vi.fn>;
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
    Object.assign(this, {
      options,
      data,
      target,
      setData: vi.fn(),
      setSize: vi.fn(),
      destroy: vi.fn(),
    });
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

/** Reactive outer props deliberately do not deep-proxy the retained history. */
function setup(history = makeHistory(), name = `panel-${nextName++}`) {
  const props = {
    name,
    history,
    revision: 0,
    metadata: { channel_units: ["µV", "mV"] },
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

/** Native label lookup also verifies that each checkbox has an accessible label. */
function checkbox(label: string): HTMLInputElement {
  const element = [...document.querySelectorAll("label")]
    .find((item) => item.textContent?.includes(label))
    ?.querySelector("input");
  if (!(element instanceof HTMLInputElement))
    throw new Error(`Missing ${label} checkbox`);
  return element;
}

function clickButton(text: string): void {
  const button = [...document.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  if (!button) throw new Error(`Missing ${text} button`);
  button.click();
  flushSync();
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
  it("mounts labelled controls, shared colors/units, chart, and latest readings together", () => {
    const h = makeHistory();
    setup(h);
    expect(
      [...document.querySelectorAll("label")].map((label) =>
        label.textContent?.replace(/\s+/g, " ").trim(),
      ),
    ).toEqual(["Channel 1: Alpha (µV)", "Channel 2: Beta (mV)"]);
    expect(checkbox("Alpha").checked).toBe(true);
    expect(checkbox("Alpha").parentElement?.textContent).toContain("µV");
    const swatch =
      checkbox("Alpha").parentElement?.querySelector<HTMLElement>(
        "[aria-hidden]",
      );
    const expectedColor = document.createElement("span");
    expectedColor.style.backgroundColor = String(
      charts[0].options.series[1].stroke,
    );
    expect(swatch?.style.backgroundColor).toBe(
      expectedColor.style.backgroundColor,
    );
    expect(readingRow("Alpha").textContent).toContain("1.250");
    expect(readingRow("Alpha").textContent).toContain("µV");
    expect(
      readingRow("Alpha")
        .querySelector("dd")
        ?.classList.contains("tabular-nums"),
    ).toBe(true);
    expect(charts[0].data[0]).toBe(h.timestamps);
    expect(charts[0].data[1]).toBe(h.values[0]);
  });

  it("uniquely numbers blank and duplicate labels and filters by original channel index", () => {
    const h = makeHistory();
    const labels = ["", " \t ", "Fp1", "Fp1"];
    h.channel_labels = [...labels];
    h.values = [[1], [2], [3], [4]];
    h.latest = [1, 2, 3, 4];
    const panel = setup(h);
    panel.update({ metadata: { channel_units: labels.map(() => "µV") } });

    const names = [
      ...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
    ].map((input) =>
      input.labels?.[0]?.textContent?.replace(/\s+/g, " ").trim(),
    );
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
    expect(charts.at(-1)?.data[1]).toBe(h.values[1]);
    expect(charts.at(-1)?.data[2]).toBe(h.values[3]);
    expect(charts.at(-1)?.options.series[2].stroke).toBe(originalColors[4]);

    checkbox("Channel 4: Fp1").click();
    flushSync();
    expect(get(channelVisibility)[panel.name]?.visibleIndices).toEqual([1]);
    checkbox("Channel 3: Fp1").click();
    flushSync();
    expect(get(channelVisibility)[panel.name]?.visibleIndices).toEqual([1, 2]);
    expect(charts.at(-1)?.data[1]).toBe(h.values[1]);
    expect(charts.at(-1)?.data[2]).toBe(h.values[2]);
    expect(charts.at(-1)?.options.series[2].stroke).toBe(originalColors[3]);
    expect(checkbox("Channel 4: Fp1").checked).toBe(false);
    expect(h.channel_labels).toEqual(labels);
    expect(
      [...document.querySelectorAll("dt")].map((item) => item.textContent),
    ).toEqual(labels);
  });

  it("updates the actual shared store/chart and dims rather than removes hidden readings", () => {
    const { name } = setup();
    checkbox("Alpha").click();
    flushSync();
    expect(get(channelVisibility)[name]?.visibleIndices).toEqual([1]);
    expect(charts.at(-1)?.options.series.map((series) => series.label)).toEqual(
      [`${name} time (s)`, "Beta"],
    );
    expect(readingRow("Alpha").classList.contains("opacity-50")).toBe(true);
    expect(readingRow("Alpha").textContent).toContain("1.250");
    expect(readingRow("Alpha").textContent).toContain("µV");
    channelVisibility.setVisible(name, 0, true);
    flushSync();
    expect(checkbox("Alpha").checked).toBe(true);
    expect(readingRow("Alpha").classList.contains("opacity-50")).toBe(false);
  });

  it("uses Show All/Hide All without mounting an invalid zero-series chart", () => {
    const { name } = setup();
    clickButton("Hide All");
    expect(get(channelVisibility)[name]?.visibleIndices).toEqual([]);
    expect(document.body.textContent).toContain("All channels hidden");
    expect(charts).toHaveLength(1);
    expect(charts[0].destroy).toHaveBeenCalledOnce();
    expect(observers[0].disconnect).toHaveBeenCalledOnce();
    expect(readingRow("Beta").classList.contains("opacity-50")).toBe(true);
    clickButton("Show All");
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
    expect(readingRow("Alpha").textContent).toContain("3.000");
    expect(charts).toHaveLength(1);
    expect(charts[0].setData).toHaveBeenCalledTimes(1);
    expect(charts[0].setData.mock.calls[0][0][1]).toBe(h.values[0]);
    h.timestamps.length = 0;
    h.values.forEach((column) => (column.length = 0));
    panel.update({ revision: 2 });
    expect(charts).toHaveLength(1);
    expect(charts[0].setData).toHaveBeenCalledTimes(2);
    expect(readingRow("Alpha").textContent).toContain("3.000");
    h.latest = [NaN];
    panel.update({ revision: 3, metadata: { channel_units: [] } });
    expect(readingRow("Alpha").textContent).toContain("—");
    expect(readingRow("Beta").textContent).toContain("—");
    expect(document.body.textContent).not.toContain("µV");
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
    expect(items[0].textContent).toContain("Beta");
    expect(items[0].querySelector("span")?.textContent).toBe("Beta");
    expect(checkbox("Channel 2: Beta").checked).toBe(true);
    expect(items[0].textContent).toContain("LSL timestamp: 12 s");
    expect(document.querySelector('[aria-label="Latest readings"]')).toBeNull();
    checkbox("Beta").click();
    flushSync();
    expect(document.querySelectorAll("li")).toHaveLength(2);
    h.markers.push({ timestamp: 13, value: "arrived", channelIndex: 0 });
    panel.update({ revision: 1 });
    expect(document.querySelector("li")?.textContent).toContain("arrived");
    clickButton("Hide All");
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
    expect(host.parentElement?.classList.contains("overflow-x-auto")).toBe(
      true,
    );
    resize(observers[0], 1024);
    resize(observers[0], 100);
    expect(charts[0].setSize.mock.calls).toEqual([
      [{ width: 1024, height: 300 }],
      [{ width: 240, height: 300 }],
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
