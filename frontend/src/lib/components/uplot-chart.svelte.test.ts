// @vitest-environment jsdom
/**
 * Lifecycle tests for the uPlot chart wrapper, with uPlot and
 * ResizeObserver mocked at the boundary.
 */
import { flushSync, mount, unmount } from "svelte";
import type uPlot from "uplot";
import type { Options } from "uplot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StreamHistory } from "$lib/stores/streams";

import {
  buildStreamChartView,
  type StreamChartInspection,
  type StreamChartMetadata,
} from "./stream-panel-data";
import UplotChart from "./uplot-chart.svelte";

vi.mock("uplot/dist/uPlot.min.css", () => ({}));

/** Recorded state of one mocked uPlot instance. */
type FakeChart = {
  options: Options;
  data: uPlot.AlignedData;
  target: HTMLElement;
  over: HTMLElement;
  scales: { x: { min: number; max: number; ori: number } };
  cursor: {
    drag: { x: boolean; setScale: boolean };
    bind: uPlot.Cursor.Bind;
    event?: MouseEvent;
  };
  dblclick: uPlot.Cursor.MouseListener | null;
  select: { left: number; top: number; width: number; height: number };
  posToVal: (position: number) => number;
  setSelect: (selection: FakeChart["select"]) => void;
  setScale: ReturnType<
    typeof vi.fn<(key: string, range: { min: number; max: number }) => void>
  >;
  redraw: ReturnType<typeof vi.fn>;
  setData: ReturnType<typeof vi.fn>;
  setSize: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

const charts = vi.hoisted((): FakeChart[] => []);

vi.mock("uplot", () => ({
  default: vi.fn(function (
    this: FakeChart,
    options: Options,
    data: uPlot.AlignedData,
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
        const changed =
          this.scales.x.min !== pending.min ||
          this.scales.x.max !== pending.max;
        Object.assign(this.scales.x, pending);
        pending = undefined;
        if (changed) {
          options.hooks?.setScale?.forEach((hook) =>
            hook?.(this as unknown as uPlot, "x"),
          );
        }
      });
    };
    Object.assign(this, {
      options,
      data,
      target,
      over,
      scales: { x: { min: 0, max: 1, ori: 0 } },
      cursor: {
        drag: { x: true, setScale: true, ...options.cursor?.drag },
        bind: {
          dblclick:
            (
              _self: uPlot,
              target: HTMLElement,
              handler: uPlot.Cursor.MouseListener,
            ) =>
            (event: MouseEvent) =>
              event.button === 0 && event.target === target
                ? handler(event)
                : null,
          mouseup:
            (
              _self: uPlot,
              _target: HTMLElement,
              handler: uPlot.Cursor.MouseListener,
            ) =>
            (event: MouseEvent) => (event.button === 0 ? handler(event) : null),
          ...options.cursor?.bind,
        },
      },
      select: { left: 0, top: 0, width: 0, height: 0 },
      posToVal: (position: number) => position,
      setSelect: (selection: FakeChart["select"]) => {
        this.select = selection;
        options.hooks?.setSelect?.forEach((hook) =>
          hook?.(this as unknown as uPlot),
        );
      },
      setData: vi.fn((next: uPlot.AlignedData, resetScales = true) => {
        this.data = next;
        options.hooks?.setData?.forEach((hook) =>
          hook?.(this as unknown as uPlot),
        );
        if (resetScales) {
          const xs = next[0];
          queueScale({ min: xs[0] ?? 0, max: xs[xs.length - 1] ?? 1 });
        }
      }),
      setScale: vi.fn((_key: string, range: { min: number; max: number }) =>
        queueScale(range),
      ),
      redraw: vi.fn(),
      setSize: vi.fn(),
      destroy: vi.fn(() => {
        if (this.dblclick) over.removeEventListener("dblclick", this.dblclick);
        over.remove();
      }),
    });
    // uPlot binds dblclick before init; the native reset hides selection silently.
    this.dblclick =
      this.cursor.bind.dblclick?.(this as unknown as uPlot, over, (event) => {
        this.cursor.event = event;
        const xs = this.data[0];
        queueScale({ min: xs[0] ?? 0, max: xs[xs.length - 1] ?? 1 });
        this.select = { left: 0, top: 0, width: 0, height: 0 };
        return null;
      }) ?? null;
    if (this.dblclick) over.addEventListener("dblclick", this.dblclick);
    options.hooks?.init?.forEach((hook) =>
      hook?.(this as unknown as uPlot, options, data),
    );
    options.hooks?.setData?.forEach((hook) => hook?.(this as unknown as uPlot));
    const xs = data[0];
    queueScale({ min: xs[0] ?? 0, max: xs[xs.length - 1] ?? 1 });
    charts.push(this);
  }),
}));

/** Recorded state of one mocked ResizeObserver. */
type FakeObserver = {
  callback: ResizeObserverCallback;
  observe: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};

let observers: FakeObserver[] = [];

/**
 * Fires a resize callback on an observer with the given width.
 *
 * @param observer - Observer whose callback to invoke.
 * @param width - Content width reported to the callback.
 * @returns Nothing; the callback runs synchronously.
 */
function resize(observer: FakeObserver, width: number): void {
  const entry = { contentRect: { width } } as ResizeObserverEntry;
  observer.callback([entry], {} as ResizeObserver);
}

/**
 * Builds chart options with the given height.
 *
 * @param height - Chart height in pixels.
 * @returns Fresh uPlot options.
 */
function makeOptions(height: number): Options {
  return { width: 300, height, series: [{}, {}] };
}

/**
 * Builds two-column aligned data from y values.
 *
 * @param ys - Y values; x values are their indices.
 * @returns Aligned data.
 */
function makeData(ys: number[]): uPlot.AlignedData {
  return [ys.map((_, i) => i), ys];
}

/**
 * Mounts the real component with reactive props.
 *
 * @param initialOptions - Options for the first render.
 * @param initialData - Data for the first render.
 * @returns Reactive props and the mounted component.
 */
function setup(
  initialOptions: Options,
  initialData: uPlot.AlignedData,
  projection: {
    metadata?: StreamChartMetadata;
    inspection?: StreamChartInspection;
  } = {},
) {
  const onLiveChange = vi.fn();
  const props = $state({
    options: initialOptions,
    data: initialData,
    class: "chart-box",
    onLiveChange,
    metadata: projection.metadata,
    inspection: projection.inspection,
  });
  const component = mount(UplotChart, { target: document.body, props });
  flushSync();
  return { props, component, onLiveChange };
}

/** Complete a real x drag: selection hook now, scale commit in a microtask. */
function zoom(chart: FakeChart, min: number, max: number): void {
  const handler = () => {
    chart.setSelect({ left: min, top: 0, width: max - min, height: 100 });
    chart.setScale("x", { min, max });
    chart.select.width = 0;
    return null;
  };
  const listener = chart.cursor.bind.mouseup?.(
    chart as unknown as uPlot,
    chart.target,
    handler,
  );
  (listener ?? handler)(new MouseEvent("mouseup", { button: 0 }));
}

beforeEach(() => {
  charts.length = 0;
  observers = [];
  vi.stubGlobal(
    "ResizeObserver",
    vi.fn(function (this: FakeObserver, callback: ResizeObserverCallback) {
      Object.assign(this, {
        callback,
        observe: vi.fn(),
        disconnect: vi.fn(),
      });
      observers.push(this);
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("uplot-chart", () => {
  it("copies every column once and reuses the bounded snapshot through eviction and repeated zooms", async () => {
    const raw: uPlot.AlignedData = [
      [100, 110, 120],
      [1, null, 3],
      new Float64Array([10, 20, 30]),
    ];
    const { props, component, onLiveChange } = setup(
      { ...makeOptions(150), series: [{}, {}, {}] },
      raw,
    );
    const liveColumns = props.data;
    const displayedColumns = charts[0].data;
    displayedColumns.forEach((column, i) =>
      expect(column).not.toBe(liveColumns[i]),
    );
    await Promise.resolve();
    zoom(charts[0], 102, 118);
    const snapshot = charts[0].data;
    expect(snapshot).not.toBe(raw);
    snapshot.forEach((column, i) => {
      expect(column).not.toBe(liveColumns[i]);
      expect(column).not.toBe(displayedColumns[i]);
      expect(Array.from(column)).toEqual(Array.from(liveColumns[i]));
    });
    expect(snapshot[2]).toBeInstanceOf(Float64Array);
    expect(charts[0].setData).toHaveBeenCalledExactlyOnceWith(snapshot, false);

    // The rolling store mutates raw columns and eventually evicts the entire window.
    liveColumns[0][0] = 1000;
    liveColumns[1][0] = 100;
    liveColumns[2][0] = 100;
    for (let revision = 0; revision < 4; revision++) {
      // Evict every retained sample in place, then publish only a new outer array.
      liveColumns.forEach((column, i) => {
        for (let j = 0; j < column.length; j++)
          column[j] = 200 + revision + i + j;
      });
      props.data = [...liveColumns] as uPlot.AlignedData;
      const scaleCalls = charts[0].setScale.mock.calls.length;
      flushSync();
      expect(charts[0].setScale).toHaveBeenCalledTimes(scaleCalls);
      zoom(charts[0], 103 + revision, 115);
      await Promise.resolve();
      expect(charts[0].data).toBe(snapshot);
      expect(charts[0].scales.x).toMatchObject({
        min: 103 + revision,
        max: 115,
      });
    }
    expect(Array.from(snapshot[0])).toEqual([100, 110, 120]);
    expect(Array.from(snapshot[1])).toEqual([1, null, 3]);
    expect(Array.from(snapshot[2])).toEqual([10, 20, 30]);
    expect(charts[0].setData).toHaveBeenCalledTimes(1);
    resize(observers[0], 500);
    expect(charts[0].data).toBe(snapshot);
    expect(onLiveChange.mock.calls).toEqual([[true], [false]]);
    component.resumeLive();
    expect(charts[0].data).toEqual(props.data);
    expect(charts[0].data).not.toBe(props.data);
    zoom(charts[0], 204, 207);
    expect(charts[0].data).not.toBe(snapshot);
    await unmount(component);
  });

  it.each(["resume", "double-click"] as const)(
    "%s immediately restores current prop data and metadata before the data effect",
    async (action) => {
      const h: StreamHistory = {
        category: "eeg",
        channel_labels: ["a", "b"],
        timestamps: [10, 11],
        values: [
          [0, 10],
          [0, 10],
        ],
        latest: [10, 10],
        markers: [],
        sampleCount: 2,
      };
      const first = buildStreamChartView("s", h)!;
      const { props, component } = setup(first.options, first.data, first);
      const chart = charts[0];
      const ticks = (axis: number, values: number[]) => {
        const format = chart.options.axes?.[axis].values;
        if (typeof format !== "function")
          throw new Error("Missing axis formatter");
        return format(chart as unknown as uPlot, values, axis, 50, 1);
      };
      const baselines = () => {
        const splits = chart.options.axes?.[1].splits;
        if (typeof splits !== "function")
          throw new Error("Missing baseline splits");
        return splits(chart as unknown as uPlot, 1, -1000, 1000, 1, 50);
      };
      await Promise.resolve();
      // Projection may already be ahead of what uPlot has actually displayed.
      const next = buildStreamChartView(
        "s",
        {
          ...h,
          timestamps: [20, 21],
          values: [
            [0, 100],
            [0, 100],
          ],
        },
        undefined,
        first,
      )!;
      zoom(chart, 10.2, 10.8);
      const snapshot = chart.data;
      expect(ticks(0, [10, 11])).toEqual(["-1", "0"]);
      // [0, 10] columns deviate by 5, so lanes are 4 * 5 apart.
      expect(baselines()).toEqual([0, 20]);
      expect(ticks(1, [0, 20])).toEqual(["b", "a"]);
      props.data = next.data;
      props.metadata = next.metadata;
      props.inspection = next.inspection;
      flushSync();
      expect(chart.data).toBe(snapshot);
      expect(ticks(0, [10, 11])).toEqual(["-1", "0"]);
      expect(baselines()).toEqual([0, 20]);

      const latest = buildStreamChartView(
        "s",
        {
          ...h,
          timestamps: [30, 31],
          values: [
            [0, 5],
            [0, 5],
          ],
        },
        undefined,
        next,
      )!;
      props.data = latest.data;
      props.metadata = latest.metadata;
      // No flush: the resume path must read props, not last processed data.
      if (action === "resume") component.resumeLive();
      else chart.over.dispatchEvent(new MouseEvent("dblclick", { button: 0 }));
      expect(chart.data).toEqual(props.data);
      expect(chart.data).not.toBe(props.data);
      expect(ticks(0, [30, 31])).toEqual(["-1", "0"]);
      expect(baselines()).toEqual([0, 10]);
      expect(ticks(1, [0, 10])).toEqual(["b", "a"]);
      await Promise.resolve();
      expect(chart.scales.x).toMatchObject({ min: 30, max: 31 });
      await unmount(component);
    },
  );

  it("resets metadata on clear and rebuild and releases the active lifecycle on cleanup", async () => {
    const metadata: StreamChartMetadata = {
      newestTimestamp: 2,
      baselineLabels: [],
      laneSpacing: 0,
    };
    const inspection = { freeze: vi.fn(), resume: vi.fn() };
    const { props, component, onLiveChange } = setup(
      makeOptions(150),
      makeData([1, 2, 3]),
      {
        metadata,
        inspection,
      },
    );
    await Promise.resolve();
    zoom(charts[0], 0.5, 1.5);
    const firstSnapshot = charts[0].data;
    expect(inspection.freeze).toHaveBeenCalledExactlyOnceWith(props.metadata);

    props.data = [[], []];
    props.metadata = { newestTimestamp: 0, baselineLabels: [], laneSpacing: 0 };
    flushSync();
    expect(inspection.resume).toHaveBeenLastCalledWith(props.metadata);
    expect(charts[0].data).toEqual(props.data);
    expect(onLiveChange).toHaveBeenLastCalledWith(true);

    props.data = makeData([4, 5, 6]);
    flushSync();
    zoom(charts[0], 0.5, 1.5);
    expect(charts[0].data).not.toBe(firstSnapshot);
    const old = charts[0];
    const nextInspection = { freeze: vi.fn(), resume: vi.fn() };
    props.inspection = nextInspection;
    props.options = makeOptions(200);
    flushSync();
    expect(inspection.resume).toHaveBeenLastCalledWith();
    expect(nextInspection.resume).toHaveBeenLastCalledWith(props.metadata);
    expect(charts[1].data).toEqual(props.data);
    expect(old.destroy).toHaveBeenCalledOnce();
    const resumeCalls = nextInspection.resume.mock.calls.length;
    zoom(charts[1], 0.5, 1.5);
    await unmount(component);
    expect(nextInspection.resume).toHaveBeenCalledTimes(resumeCalls + 1);
    expect(nextInspection.resume).toHaveBeenLastCalledWith();
    const notifications = onLiveChange.mock.calls.length;
    const freezeCalls = nextInspection.freeze.mock.calls.length;
    zoom(old, 0.1, 0.9);
    zoom(charts[1], 0.1, 0.9);
    component.resumeLive();
    expect(nextInspection.freeze).toHaveBeenCalledTimes(freezeCalls);
    expect(onLiveChange).toHaveBeenCalledTimes(notifications);
  });

  it("resumes live after a native double-click", async () => {
    const { props, component, onLiveChange } = setup(
      makeOptions(150),
      makeData([1, 2, 3]),
    );
    await Promise.resolve();
    zoom(charts[0], 0.5, 1.5);
    await Promise.resolve();
    charts[0].over.dispatchEvent(new MouseEvent("dblclick", { button: 0 }));
    expect(onLiveChange.mock.calls).toEqual([[true], [false], [true]]);
    await Promise.resolve();
    expect(charts[0].scales.x).toMatchObject({ min: 0, max: 2 });
    expect(charts[0].select.width).toBe(0);
    props.data = [
      [20, 30],
      [4, 5],
    ];
    flushSync();
    await Promise.resolve();
    expect(charts[0].scales.x).toMatchObject({ min: 20, max: 30 });
    expect(charts[0].setData).toHaveBeenLastCalledWith(props.data);
    unmount(component);
  });

  it("ignores stale double-click callbacks after rebuild and unmount", async () => {
    const { props, component, onLiveChange } = setup(
      makeOptions(150),
      makeData([1, 2, 3]),
    );
    await Promise.resolve();
    const stale = charts[0].dblclick;
    props.options = makeOptions(200);
    flushSync();
    await Promise.resolve();
    zoom(charts[1], 0.5, 1.5);
    await Promise.resolve();
    const calls = onLiveChange.mock.calls.length;
    const previousEvent = charts[0].cursor.event;
    const staleEvent = new MouseEvent("dblclick", { button: 0 });
    // Retired overlays cannot dispatch into the rebuilt chart's binding.
    charts[0].over.dispatchEvent(staleEvent);
    stale?.(staleEvent);
    expect(charts[0].cursor.event).toBe(previousEvent);
    expect(onLiveChange).toHaveBeenCalledTimes(calls);
    props.data = [
      [20, 30],
      [4, 5],
    ];
    flushSync();
    await Promise.resolve();
    expect(charts[1].scales.x).toMatchObject({ min: 0.5, max: 1.5 });
    const latest = charts[1].dblclick;
    unmount(component);
    const unmountedEvent = new MouseEvent("dblclick", { button: 0 });
    charts[1].over.dispatchEvent(unmountedEvent);
    latest?.(unmountedEvent);
    expect(onLiveChange).toHaveBeenCalledTimes(calls);
  });

  it("preserves an absolute user x range as rolling data advances or expires", async () => {
    const { props, component, onLiveChange } = setup(
      {
        ...makeOptions(150),
        cursor: { drag: { x: true, y: false, setScale: true } },
      },
      [
        [100, 110, 120],
        [1, 2, 3],
      ],
    );
    await Promise.resolve();
    zoom(charts[0], 102, 108);
    // Data can arrive before uPlot has committed the user's scale change.
    props.data = [
      [130, 140, 150],
      [4, 5, 6],
    ];
    flushSync();
    await Promise.resolve();

    expect(onLiveChange).toHaveBeenLastCalledWith(false);
    expect(charts[0].data).toEqual([
      [100, 110, 120],
      [1, 2, 3],
    ]);
    expect(charts[0].data).not.toBe(props.data);
    expect(charts[0].setData).toHaveBeenCalledExactlyOnceWith(
      charts[0].data,
      false,
    );
    expect(charts[0].scales.x).toMatchObject({ min: 102, max: 108 });
    expect(charts).toHaveLength(1);
    resize(observers[0], 500);
    expect(onLiveChange).toHaveBeenLastCalledWith(false);
    unmount(component);
  });

  it("resumes the latest rolling range and keeps following incoming data", async () => {
    const { props, component, onLiveChange } = setup(
      makeOptions(150),
      makeData([1, 2, 3]),
    );
    await Promise.resolve();
    zoom(charts[0], 0.5, 1.5);
    await Promise.resolve();
    props.data = [
      [20, 30],
      [4, 5],
    ];
    flushSync();
    component.resumeLive();
    await Promise.resolve();
    expect(onLiveChange).toHaveBeenLastCalledWith(true);
    expect(charts[0].scales.x).toMatchObject({ min: 20, max: 30 });
    props.data = [
      [40, 50],
      [6, 7],
    ];
    flushSync();
    await Promise.resolve();
    expect(charts[0].scales.x).toMatchObject({ min: 40, max: 50 });
    expect(onLiveChange.mock.calls).toEqual([[true], [false], [true]]);
    unmount(component);
  });

  it("does not mistake deferred programmatic scales or selections for user zoom", async () => {
    const setScale = vi.fn();
    const setSelect = vi.fn();
    const setData = vi.fn();
    const options = {
      ...makeOptions(150),
      hooks: {
        setScale: [setScale],
        setSelect: [setSelect],
        setData: [setData],
      },
    };
    const { props, component, onLiveChange } = setup(
      options,
      makeData([1, 2, 3]),
    );
    await Promise.resolve();
    charts[0].setScale("x", { min: 0.5, max: 1.5 });
    charts[0].setSelect({ left: 0.5, top: 0, width: 1, height: 100 });
    await Promise.resolve();
    props.data = [
      [10, 20],
      [3, 4],
    ];
    flushSync();
    await Promise.resolve();
    expect(onLiveChange.mock.calls).toEqual([[true]]);
    expect(charts[0].scales.x).toMatchObject({ min: 10, max: 20 });
    expect(setScale).toHaveBeenCalled();
    expect(setSelect).toHaveBeenCalledOnce();
    expect(setData).toHaveBeenCalledTimes(2);
    expect(options.hooks.setSelect).toEqual([setSelect]);
    unmount(component);
  });

  it("resets live following on clear and options reconstruction", async () => {
    const { props, component, onLiveChange } = setup(
      makeOptions(150),
      makeData([1, 2, 3]),
    );
    await Promise.resolve();
    zoom(charts[0], 0.5, 1.5);
    props.data = [[], []];
    flushSync();
    await Promise.resolve();
    expect(onLiveChange).toHaveBeenLastCalledWith(true);
    props.data = [
      [100, 110],
      [1, 2],
    ];
    flushSync();
    await Promise.resolve();
    expect(charts[0].scales.x).toMatchObject({ min: 100, max: 110 });
    zoom(charts[0], 102, 108);
    props.options = makeOptions(200);
    flushSync();
    await Promise.resolve();
    expect(onLiveChange).toHaveBeenLastCalledWith(true);
    expect(charts[1].scales.x).toMatchObject({ min: 100, max: 110 });
    const count = onLiveChange.mock.calls.length;
    zoom(charts[0], 103, 107);
    await Promise.resolve();
    expect(onLiveChange).toHaveBeenCalledTimes(count);
    unmount(component);
    component.resumeLive();
  });

  it("runs caller hooks beside its own without mutating their options", async () => {
    const init = vi.fn();
    const setSelect = vi.fn();
    const options = {
      ...makeOptions(150),
      hooks: { init: [init], setSelect: [setSelect] },
    };
    const { component, onLiveChange } = setup(options, makeData([1, 2, 3]));
    await Promise.resolve();
    zoom(charts[0], 0.5, 1.5);
    expect(onLiveChange).toHaveBeenLastCalledWith(false);
    expect(init).toHaveBeenCalledOnce();
    expect(setSelect).toHaveBeenCalledOnce();
    expect(options.hooks).toEqual({ init: [init], setSelect: [setSelect] });
    unmount(component);
  });

  it("constructs one chart with initial options and data", () => {
    const options = makeOptions(150);
    const data = makeData([1, 2]);
    const { component } = setup(options, data);

    expect(charts).toHaveLength(1);
    expect(charts[0].options).toMatchObject({ height: 150, series: [{}, {}] });
    expect(charts[0].options.width).toBe(300);
    expect(charts[0].data).toEqual(data);
    expect(observers[0].observe).toHaveBeenCalledWith(charts[0].target);
    unmount(component);
  });

  it("keeps full-width shrink constraints alongside caller classes", () => {
    const { props, component } = setup(makeOptions(150), makeData([1]));
    const host = charts[0].target;

    expect([...host.classList]).toEqual(
      expect.arrayContaining(["w-full", "min-w-0", "chart-box"]),
    );
    props.class = "custom-chart";
    flushSync();
    expect([...host.classList]).toEqual(
      expect.arrayContaining(["w-full", "min-w-0", "custom-chart"]),
    );
    expect(host.classList.contains("chart-box")).toBe(false);
    unmount(component);
  });

  it("pushes data updates via setData without rebuilding", () => {
    const { props, component } = setup(makeOptions(150), makeData([1]));
    const next = [makeData([2]), makeData([3]), makeData([4])];
    for (const data of next) {
      props.data = data;
      flushSync();
    }

    expect(charts).toHaveLength(1);
    expect(charts[0].destroy).not.toHaveBeenCalled();
    expect(charts[0].setData.mock.calls).toEqual(next.map((d) => [d]));
    unmount(component);
  });

  it("rebuilds on options change using the latest data", () => {
    const { props, component } = setup(makeOptions(150), makeData([1]));
    const later = makeData([2]);
    props.data = later;
    flushSync();
    props.options = makeOptions(200);
    flushSync();

    expect(charts).toHaveLength(2);
    expect(charts[0].destroy).toHaveBeenCalledTimes(1);
    expect(charts[1].data).toEqual(later);

    const both = makeData([3]);
    props.options = makeOptions(250);
    props.data = both;
    flushSync();

    expect(charts).toHaveLength(3);
    expect(charts[1].destroy).toHaveBeenCalledTimes(1);
    expect(charts[2].data).toEqual(both);
    expect(charts[2].options.height).toBe(250);
    unmount(component);
  });

  it("leaves no stale charts or observers after repeated cycles", () => {
    const { props, component } = setup(makeOptions(100), makeData([0]));
    for (let i = 1; i <= 4; i++) {
      props.options = makeOptions(100 + i);
      props.data = makeData([i]);
      flushSync();
    }

    expect(charts).toHaveLength(5);
    expect(observers).toHaveLength(5);
    charts.slice(0, 4).forEach((c) => expect(c.destroy).toHaveBeenCalledOnce());
    observers
      .slice(0, 4)
      .forEach((o) => expect(o.disconnect).toHaveBeenCalledOnce());
    observers.slice(0, 4).forEach((o) => resize(o, 500));
    charts.slice(0, 4).forEach((c) => expect(c.setSize).not.toHaveBeenCalled());
    expect(charts[4].destroy).not.toHaveBeenCalled();
    unmount(component);
  });

  it("shrinks and grows without rebuilding, keeping the current height", () => {
    const { props, component } = setup(makeOptions(150), makeData([1]));
    resize(observers[0], 1024);
    resize(observers[0], 0);
    resize(observers[0], 100);
    resize(observers[0], 640);
    const next = makeData([2]);
    props.data = next;
    flushSync();
    resize(observers[0], 1280);
    flushSync();

    expect(charts[0].setSize.mock.calls).toEqual([
      [{ width: 1024, height: 150 }],
      [{ width: 240, height: 150 }],
      [{ width: 240, height: 150 }],
      [{ width: 640, height: 150 }],
      [{ width: 1280, height: 150 }],
    ]);
    expect(charts).toHaveLength(1);
    expect(observers).toHaveLength(1);
    expect(charts[0].destroy).not.toHaveBeenCalled();
    expect(charts[0].setData).toHaveBeenCalledExactlyOnceWith(next);

    props.options = makeOptions(320);
    flushSync();
    resize(observers[1], 800);

    expect(charts[1].setSize).toHaveBeenCalledWith({ width: 800, height: 320 });
    unmount(component);
  });

  it("destroys the chart and disconnects on unmount", () => {
    const { props, component } = setup(makeOptions(150), makeData([1]));
    unmount(component);

    expect(charts[0].destroy).toHaveBeenCalledOnce();
    expect(observers[0].disconnect).toHaveBeenCalledOnce();
    resize(observers[0], 500);
    props.data = makeData([9]);
    flushSync();

    expect(charts[0].setSize).not.toHaveBeenCalled();
    expect(charts[0].setData).not.toHaveBeenCalled();
    expect(charts).toHaveLength(1);
  });

  it("does not mutate caller options or data", () => {
    const options = makeOptions(150);
    const data = makeData([1, 2, 3]);
    const optionsCopy = structuredClone(options);
    const dataCopy = structuredClone(data);
    const { props, component } = setup(options, data);
    resize(observers[0], 900);
    props.options = makeOptions(200);
    flushSync();
    unmount(component);

    expect(options).toEqual(optionsCopy);
    expect(data).toEqual(dataCopy);
  });
});
