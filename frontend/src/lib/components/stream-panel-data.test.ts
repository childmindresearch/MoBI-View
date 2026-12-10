/** Behavioral coverage for stream-panel projections over mutable retained data. */

import { get } from "svelte/store";
import type uPlot from "uplot";
import { describe, expect, it } from "vitest";

import { createChannelVisibilityStore } from "$lib/stores/channel-visibility";
import {
  MAX_POINTS,
  WINDOW_SECONDS,
  type StreamHistory,
} from "$lib/stores/streams";
import { channelColor, GRAYSCALE_COLOR } from "$lib/stream-colors";

import {
  buildChannelReadings,
  buildMarkerEvents,
  buildStreamChartView,
  measureRate,
  type StreamChartView,
} from "./stream-panel-data";

/** Supplies distinct columns and retained readings so index errors are visible. */
function history(): StreamHistory {
  return {
    category: "numeric",
    channel_labels: ["a", "b", "c"],
    timestamps: [1, 2],
    values: [
      [1, 10],
      [2, 20],
      [3, 30],
    ],
    latest: [10, 20, 30],
    markers: [],
    sampleCount: 2,
  };
}

/** Uses the shared immutable store, rather than a mutable selection stand-in. */
function selection(h: StreamHistory, hidden: number[] = []) {
  const store = createChannelVisibilityStore();
  store.syncLayout("s", h.channel_labels);
  hidden.forEach((index) => store.setVisible("s", index, false));
  return get(store).s;
}

/** Exercises configured axis callbacks without requiring a browser canvas. */
function axisValues(
  view: StreamChartView,
  axisIndex: number,
  splits: number[],
) {
  const values = view.options.axes?.[axisIndex].values;
  if (typeof values !== "function") throw new Error("Expected dynamic labels");
  return values({} as uPlot, splits, axisIndex, 50, 1);
}

/** Reads stacked ticks as uPlot does, in ascending scale order. */
function baselines(view: StreamChartView): number[] {
  const splits = view.options.axes?.[1].splits;
  if (typeof splits !== "function") throw new Error("Expected dynamic splits");
  return splits({} as uPlot, 1, -1000, 1000, 1, 50);
}

/** Ranges the x scale as uPlot does, from the bounds it proposes. */
function timeRange(view: StreamChartView, min: number, max: number) {
  const range = view.options.scales?.x.range;
  if (typeof range !== "function") throw new Error("Expected a dynamic range");
  return range({} as uPlot, min, max, "x");
}

/** Reads time ticks as uPlot does for a scale and the increment it chose. */
function timeTicks(
  view: StreamChartView,
  min: number,
  max: number,
  increment: number,
): number[] {
  const splits = view.options.axes?.[0].splits;
  if (typeof splits !== "function") throw new Error("Expected dynamic splits");
  return splits({} as uPlot, 0, min, max, increment, 50);
}

describe("buildChannelReadings", () => {
  it("keeps controls, readings, units, and colors aligned to original indices", () => {
    const h = history();
    const readings = buildChannelReadings(h, selection(h, [0, 1]), {
      channel_units: ["mV", "V", "µV"],
    });
    expect(readings).toEqual([
      {
        channelIndex: 0,
        label: "a",
        color: channelColor(0),
        visible: false,
        value: 10,
        unit: "mV",
      },
      {
        channelIndex: 1,
        label: "b",
        color: channelColor(1),
        visible: false,
        value: 20,
        unit: "V",
      },
      {
        channelIndex: 2,
        label: "c",
        color: channelColor(2),
        visible: true,
        value: 30,
        unit: "µV",
      },
    ]);
  });

  it("uses retained latest values even after buffers or the latest batch are empty", () => {
    const h = history();
    h.timestamps.length = 0;
    h.values.forEach((column) => (column.length = 0));
    expect(
      buildChannelReadings(h, undefined, { channel_units: ["µV"] }).map(
        (r) => r.value,
      ),
    ).toEqual([10, 20, 30]);
    expect(
      buildChannelReadings(h, undefined, { channel_units: ["µV"] }).map(
        (r) => r.unit,
      ),
    ).toEqual(["µV", undefined, undefined]);
  });

  it("normalizes missing and nonfinite values without losing string markers or zero", () => {
    const h = history();
    h.channel_labels = [
      "zero",
      "nan",
      "positive",
      "negative",
      "missing",
      "marker",
    ];
    h.latest = [0, NaN, Infinity, -Infinity];
    expect(buildChannelReadings(h).map((r) => r.value)).toEqual([
      0,
      null,
      null,
      null,
      null,
      null,
    ]);
    h.latest = ["start", ""];
    expect(
      buildChannelReadings(h)
        .slice(0, 2)
        .map((r) => r.value),
    ).toEqual(["start", ""]);
    expect(buildChannelReadings(h).every((r) => r.unit === undefined)).toBe(
      true,
    );
  });

  it("defaults missing or stale visibility to all channels and accepts empty layouts", () => {
    const h = history();
    const stale = selection(h, [0, 1, 2]);
    h.channel_labels.reverse();
    expect(buildChannelReadings(h, stale).every((r) => r.visible)).toBe(true);
    h.channel_labels = ["new"];
    expect(buildChannelReadings(h, stale)[0].visible).toBe(true);
    expect(buildChannelReadings(h)[0].visible).toBe(true);
    h.channel_labels = [];
    expect(buildChannelReadings(h)).toEqual([]);
  });

  it("colors every channel gray only for a grayscale EEG stream", () => {
    const h = history();
    const colors = () =>
      buildChannelReadings(h, undefined, undefined, true).map(
        (reading) => reading.color,
      );
    expect(colors()).toEqual([0, 1, 2].map(channelColor));
    h.category = "eeg";
    expect(colors()).toEqual([
      GRAYSCALE_COLOR,
      GRAYSCALE_COLOR,
      GRAYSCALE_COLOR,
    ]);
    expect(buildChannelReadings(h).map((reading) => reading.color)).toEqual(
      [0, 1, 2].map(channelColor),
    );
  });
});

describe("measureRate", () => {
  it("divides the retained rows' intervals by the time they span", () => {
    const h = history();
    h.timestamps = [10, 10.5, 11, 12];
    expect(measureRate(h)).toBe(1.5);
  });

  it.each([
    ["no rows", []],
    ["one row", [10]],
    ["rows at one instant", [10, 10]],
  ])("is undefined for %s", (_case, timestamps) => {
    const h = history();
    h.timestamps = timestamps;
    expect(measureRate(h)).toBeUndefined();
  });
});

describe("buildStreamChartView", () => {
  it.each([
    ["numeric", "stacked", 12, 0, false, 450],
    ["eeg", "stacked", 6, 0, false, 450],
    ["eeg", "stacked", 12, 2, false, 680],
    ["eeg", "overlaid", 28, 0, true, 260],
    ["eeg", "stacked", 28, 0, true, 528],
  ] as const)(
    "sizes %s/%s with %i channels and %i hidden (compact: %s) to %ipx",
    (category, mode, count, hiddenCount, compact, height) => {
      const h = history();
      h.category = category;
      h.channel_labels = Array.from({ length: count }, (_, i) => `ch${i}`);
      h.values = h.channel_labels.map(() => [1, 2]);
      const hidden = Array.from({ length: hiddenCount }, (_, i) => i);
      const view = buildStreamChartView(
        "s",
        h,
        selection(h, hidden),
        undefined,
        { mode, compact },
      )!;
      expect(view.options.height).toBe(height);
    },
  );

  it("widens stacked and overlaid y axes to fit their longest tick label", () => {
    const h = history();
    h.category = "eeg";
    for (const mode of ["stacked", "overlaid"] as const) {
      const size = buildStreamChartView("s", h, undefined, undefined, { mode })
        ?.options.axes?.[1].size;
      if (typeof size !== "function") throw new Error("Expected dynamic size");
      const measure = (values: string[] | null) =>
        size({} as uPlot, values as string[], 1, 0);
      expect(measure(null)).toBe(50);
      expect(measure(["0", "500"])).toBe(50);
      expect(measure(["0", "2,000,000,000"])).toBe(18 + 13 * 7);
    }
  });

  it("freezes axes from the displayed revision even after a newer projection", () => {
    const h = history();
    h.category = "eeg";
    const displayed = buildStreamChartView("s", h)!;
    const displayedMetadata = structuredClone(displayed.metadata);
    h.timestamps.push(3);
    h.values.forEach((column) => column.push(101));
    const pending = buildStreamChartView("s", h, undefined, displayed)!;
    displayed.inspection.freeze(displayed.metadata);
    expect(axisValues(displayed, 0, [1, 2])).toEqual(["-1", "0"]);
    // Channel standard deviations are 4.5, 9, and 13.5, so lanes are 4 * 9 apart.
    expect(baselines(displayed)).toEqual([0, 36, 72]);
    expect(axisValues(displayed, 1, [0, 36, 72])).toEqual(["c", "b", "a"]);

    h.timestamps = [10, 11];
    h.values = [
      [0, 10],
      [0, 10],
      [0, 10],
    ];
    // The pending revision covered two seconds, settling its lanes; refit them.
    const latest = buildStreamChartView("s", h, undefined, pending, {
      fit: 1,
    })!;
    // Repeated native zooms must not replace the first inspection metadata.
    latest.inspection.freeze(latest.metadata);
    expect(latest.options).toBe(displayed.options);
    expect(latest.inspection).toBe(displayed.inspection);
    expect(displayed.metadata).toEqual(displayedMetadata);
    expect(axisValues(latest, 0, [1, 2])).toEqual(["-1", "0"]);
    expect(baselines(latest)).toEqual([0, 36, 72]);
    expect(axisValues(latest, 1, [0, 36, 72])).toEqual(["c", "b", "a"]);

    latest.inspection.resume();
    expect(axisValues(latest, 0, [10, 11])).toEqual(["-1", "0"]);
    expect(baselines(latest)).toEqual([0, 20, 40]);
    expect(axisValues(latest, 1, [0, 20, 40])).toEqual(["c", "b", "a"]);
    h.timestamps.push(12);
    buildStreamChartView("s", h, undefined, latest);
    expect(axisValues(latest, 0, [10, 12])).toEqual(["-2", "0"]);
  });

  it("selects raw columns using original indices and shares control colors", () => {
    const h = history();
    const visible = selection(h, [0, 1]);
    const view = buildStreamChartView("s", h, visible);
    expect(view?.data).toHaveLength(2);
    expect(view?.data[0]).toBe(h.timestamps);
    expect(view?.data[1]).toBe(h.values[2]);
    expect(view?.options.series.map((series) => series.label)).toEqual([
      "s time (s)",
      "c",
    ]);
    expect(view?.options.series[1].stroke).toBe(
      buildChannelReadings(h, visible)[2].color,
    );
    expect(view?.options.scales?.x.time).toBe(false);
  });

  it("reuses options across in-place appends, clears, and equal selection snapshots", () => {
    const h = history();
    const first = buildStreamChartView("s", h, selection(h));
    h.timestamps.push(3);
    h.values.forEach((column) => column.push(40));
    h.latest = [40, 40, 40];
    const appended = buildStreamChartView("s", h, selection(h), first);
    expect(appended?.options).toBe(first?.options);
    expect(appended?.key).toBe(first?.key);
    expect(appended?.data).not.toBe(first?.data);
    h.timestamps.length = 0;
    h.values.forEach((column) => (column.length = 0));
    const cleared = buildStreamChartView("s", h, selection(h), appended);
    expect(cleared?.options).toBe(first?.options);
    expect(cleared?.data[0]).toBe(h.timestamps);
    h.values.forEach((column, i) => expect(cleared?.data[i + 1]).toBe(column));
    expect(cleared?.data).toEqual([[], [], [], []]);
  });

  it("keeps options for replacement history with equal stream/layout/selection", () => {
    const first = buildStreamChartView("s", history());
    const replacement = history();
    const next = buildStreamChartView("s", replacement, undefined, first);
    expect(next?.options).toBe(first?.options);
    expect(next?.data[1]).toBe(replacement.values[0]);
  });

  it("keys options by category, layout generation, and effective EEG mode", () => {
    const h = history();
    const overlay = { mode: "overlaid" } as const;
    const numeric = buildStreamChartView("s", h)!;
    expect(
      buildStreamChartView("s", h, undefined, numeric, overlay)?.options,
    ).toBe(numeric.options);
    h.category = "eeg";
    const stacked = buildStreamChartView("s", h, undefined, numeric)!;
    expect(stacked.options).not.toBe(numeric.options);
    const overlaid = buildStreamChartView("s", h, undefined, stacked, overlay)!;
    expect(overlaid.options).not.toBe(stacked.options);
    h.values.forEach((column, index) => {
      expect(overlaid.data[index + 1]).toBe(column);
    });
    h.layoutGeneration = 2;
    expect(
      buildStreamChartView("s", h, undefined, overlaid, overlay)?.options,
    ).not.toBe(overlaid.options);
  });

  it("centers visible EEG traces on descending baselines with original labels/colors", () => {
    const h = history();
    h.category = "eeg";
    h.values = [
      [100, 104],
      [0, 10000],
      [-8, 2],
    ];
    const before = structuredClone(h);
    const view = buildStreamChartView("s", h, selection(h, [1]))!;
    expect(view.data[0]).toBe(h.timestamps);
    expect(view.data[1]).toBeInstanceOf(Float64Array);
    expect(view.data[2]).toBeInstanceOf(Float64Array);
    // Visible deviations 2 and 5 have median 3.5; the hidden 10000 range is ignored.
    expect(Array.from(view.data[1])).toEqual([12, 16]);
    expect(Array.from(view.data[2])).toEqual([-5, 5]);
    expect(baselines(view)).toEqual([0, 14]);
    expect(axisValues(view, 1, [0, 14])).toEqual(["c", "a"]);
    expect(view.options.series.slice(1).map((series) => series.stroke)).toEqual(
      [channelColor(0), channelColor(2)],
    );
    expect(h).toEqual(before);
    expect(buildChannelReadings(h).map((reading) => reading.value)).toEqual([
      10, 20, 30,
    ]);
  });

  it.each(["flat", "empty", "nonfinite"])(
    "uses unit baseline spacing for %s EEG columns without mutating raw values",
    (kind) => {
      const h = history();
      h.category = "eeg";
      h.values =
        kind === "flat"
          ? [
              [100, 100],
              [-50, -50],
              [0, 0],
            ]
          : kind === "empty"
            ? [[], [], []]
            : [
                [NaN, Infinity],
                [-Infinity, NaN],
                [Infinity, -Infinity],
              ];
      if (kind === "empty") h.timestamps = [];
      const before = structuredClone(h);
      const view = buildStreamChartView("s", h)!;
      expect(baselines(view)).toEqual([0, 1, 2]);
      expect(axisValues(view, 1, [0, 1, 2])).toEqual(["c", "b", "a"]);
      for (let index = 1; index < view.data.length; index++) {
        const column = Array.from(view.data[index]);
        expect(column).toEqual(
          kind === "flat"
            ? [3 - index, 3 - index]
            : kind === "empty"
              ? []
              : [null, null],
        );
      }
      expect(h).toEqual(before);
    },
  );

  it("ignores nonfinite samples when centering and measuring visible EEG ranges", () => {
    const h = history();
    h.category = "eeg";
    h.timestamps = [1, 2, 3, 4];
    h.values = [
      [NaN, 10, 20, Infinity],
      [0, 2, -Infinity, NaN],
      [7, 7, 7, 7],
    ];
    const view = buildStreamChartView("s", h)!;
    // Finite deviations are 5, 1, and 0; the flat channel does not set the scale.
    expect(baselines(view)).toEqual([0, 12, 24]);
    expect(Array.from(view.data[1])).toEqual([null, 19, 29, null]);
    expect(Array.from(view.data[2])).toEqual([11, 13, null, null]);
  });

  it("draws missing overlay values as null gaps and shares complete columns", () => {
    // uPlot autoscales from a series' first non-null value, so a NaN there
    // would make the whole y range NaN and blank the chart.
    const h = history();
    h.values = [
      [NaN, 10],
      [2, Infinity],
      [3, 30],
    ];
    const before = structuredClone(h);
    const view = buildStreamChartView("s", h)!;
    expect(view.data.slice(1)).toEqual([
      [null, 10],
      [2, null],
      [3, 30],
    ]);
    expect(view.data[3]).toBe(h.values[2]);
    expect(h).toEqual(before);
  });

  it("centers a single visible EEG channel at zero and supports no visible channels", () => {
    const h = history();
    h.category = "eeg";
    const single = buildStreamChartView("s", h, selection(h, [0, 1]))!;
    expect(baselines(single)).toEqual([0]);
    expect(axisValues(single, 1, [0])).toEqual(["c"]);
    expect(Array.from(single.data[1])).toEqual([-13.5, 13.5]);
    const hidden = buildStreamChartView("s", h, selection(h, [0, 1, 2]))!;
    expect(hidden.data).toEqual([h.timestamps]);
    expect(baselines(hidden)).toEqual([]);
    h.channel_labels = [];
    h.values = [];
    expect(buildStreamChartView("s", h)?.data).toEqual([h.timestamps]);
  });

  it("draws ingested high-passed EEG columns without re-centring them", () => {
    const h = history();
    h.category = "eeg";
    h.values = [
      [1000, 1004],
      [-500, -480],
      [7, 9],
    ];
    h.highPassed = [
      [-1, 1],
      [-5, 5],
      [0, 2],
    ];
    const before = structuredClone(h);
    const view = buildStreamChartView("s", h)!;
    // Spreads 1, 5, and 1 have median 1, so lanes are 4 apart; the raw offsets
    // and the third column's mean of 1 are not subtracted. The middle channel's
    // ±5 reaches past the neighbouring baselines at 0 and 8.
    expect(view.metadata.laneSpacing).toBe(4);
    expect(Array.from(view.data[1])).toEqual([7, 9]);
    expect(Array.from(view.data[2])).toEqual([-1, 9]);
    expect(Array.from(view.data[3])).toEqual([0, 2]);
    expect(h).toEqual(before);
  });

  it("holds settled lanes so drawn traces stay put until a refit", () => {
    const h = history();
    h.category = "eeg";
    h.timestamps = [0, 1, 2, 3];
    h.values = h.channel_labels.map(() => [0, 0, 0, 0]);
    const highPassed = h.channel_labels.map(() => [-5, 5, -5, 5]);
    h.highPassed = highPassed;
    const first = buildStreamChartView("s", h)!;
    expect(first.metadata.laneSpacing).toBe(20);
    const drawn = first.data.slice(1).map((column) => Array.from(column));

    // A much larger artifact neither re-centres nor stretches what is drawn.
    h.timestamps.push(4);
    h.values.forEach((column) => column.push(0));
    highPassed.forEach((column) => column.push(500));
    const next = buildStreamChartView("s", h, undefined, first)!;
    expect(next.options).toBe(first.options);
    expect(next.metadata.laneSpacing).toBe(20);
    expect(
      next.data.slice(1).map((column) => Array.from(column).slice(0, 4)),
    ).toEqual(drawn);
    const zoomed = buildStreamChartView("s", h, undefined, next, { gain: 2 })!;
    expect(zoomed.metadata.laneSpacing).toBe(10);

    // A refit measures the current window: mean 100, variance 40020.
    const refitted = buildStreamChartView("s", h, undefined, zoomed, {
      fit: 1,
    })!;
    expect(refitted.options).toBe(first.options);
    expect(refitted.metadata.laneSpacing).toBe(4 * Math.sqrt(40020));
  });

  it("settles lanes once a fast stream reaches MAX_POINTS in under two seconds", () => {
    const h = history();
    h.category = "eeg";
    h.timestamps = Array.from({ length: MAX_POINTS }, (_, i) => i / MAX_POINTS);
    h.values = h.channel_labels.map(() => h.timestamps.map(() => 0));
    const highPassed: number[][] = h.channel_labels.map(() =>
      h.timestamps.map((_, i) => (i % 2 ? 5 : -5)),
    );
    h.highPassed = highPassed;
    const first = buildStreamChartView("s", h)!;
    expect(first.metadata.laneSpacing).toBe(20);
    highPassed.forEach((column) => column.fill(50, 0, 10));
    expect(
      buildStreamChartView("s", h, undefined, first)?.metadata.laneSpacing,
    ).toBe(20);
  });

  it("sizes lanes from the typical channel and leaves large excursions unclipped", () => {
    const h = history();
    h.category = "eeg";
    h.channel_labels = ["a", "rail", "flat", "d"];
    h.values = [
      [0, 10],
      [-10000, 10000],
      [7, 7],
      [2, 12],
    ];
    const before = structuredClone(h);
    const view = buildStreamChartView("s", h)!;
    // Deviations 5, 10000, 0 (ignored), and 5 have median 5, so lanes are 20 apart.
    expect(view.metadata.laneSpacing).toBe(20);
    expect(baselines(view)).toEqual([0, 20, 40, 60]);
    expect(Array.from(view.data[1])).toEqual([55, 65]);
    // The railing channel draws across its neighbours' lanes, unflattened.
    expect(Array.from(view.data[2])).toEqual([-9960, 10040]);
    expect(Array.from(view.data[3])).toEqual([20, 20]);
    expect(Array.from(view.data[4])).toEqual([-5, 5]);
    expect(h).toEqual(before);
  });

  it("draws every EEG trace in one gray in new options when grayscale", () => {
    const h = history();
    h.category = "eeg";
    const strokes = (view: StreamChartView | undefined) =>
      view?.options.series.slice(1).map((series) => series.stroke);
    const gray = [GRAYSCALE_COLOR, GRAYSCALE_COLOR, GRAYSCALE_COLOR];
    const colored = buildStreamChartView("s", h)!;
    expect(strokes(colored)).toEqual([0, 1, 2].map(channelColor));

    const grayscale = (previous?: StreamChartView) =>
      buildStreamChartView("s", h, undefined, previous, { grayscale: true });
    const stacked = grayscale(colored)!;
    expect(stacked.options).not.toBe(colored.options);
    expect(strokes(stacked)).toEqual(gray);
    expect(grayscale(stacked)?.options).toBe(stacked.options);
    const overlaid = buildStreamChartView("s", h, undefined, stacked, {
      mode: "overlaid",
      grayscale: true,
    });
    expect(strokes(overlaid)).toEqual(gray);
    expect(strokes(buildStreamChartView("s", h, undefined, stacked))).toEqual(
      [0, 1, 2].map(channelColor),
    );

    h.category = "numeric";
    expect(strokes(grayscale())).toEqual([0, 1, 2].map(channelColor));
  });

  it("keeps settled lanes when grayscale changes only the colors", () => {
    const h = history();
    h.category = "eeg";
    h.timestamps = [0, 1, 2, 3];
    h.values = h.channel_labels.map(() => [-5, 5, -5, 5]);
    const colored = buildStreamChartView("s", h)!;
    expect(colored.metadata.laneSpacing).toBe(20);

    // The larger signal would refit lanes 200 apart; a color change keeps them.
    h.values = h.channel_labels.map(() => [-50, 50, -50, 50]);
    const gray = buildStreamChartView("s", h, undefined, colored, {
      grayscale: true,
    })!;
    expect(gray.options).not.toBe(colored.options);
    expect(gray.metadata.laneSpacing).toBe(20);
    expect(baselines(gray)).toEqual([0, 20, 40]);

    // A rebuild for another selection still fits lanes to the current data.
    const filtered = buildStreamChartView("s", h, selection(h, [0]), gray, {
      grayscale: true,
    });
    expect(filtered?.metadata.laneSpacing).toBe(200);
  });

  it("scales stacked amplitude by gain without replacing options", () => {
    const h = history();
    h.category = "eeg";
    h.values = [
      [0, 10],
      [0, 10],
      [0, 10],
    ];
    const first = buildStreamChartView("s", h)!;
    expect(first.metadata.laneSpacing).toBe(20);
    const zoomed = buildStreamChartView("s", h, undefined, first, { gain: 2 })!;
    expect(zoomed.options).toBe(first.options);
    expect(zoomed.metadata.laneSpacing).toBe(10);
    expect(baselines(zoomed)).toEqual([0, 10, 20]);
    expect(Array.from(zoomed.data[1])).toEqual([15, 25]);
    const reduced = buildStreamChartView("s", h, undefined, zoomed, {
      gain: 0.5,
    })!;
    expect(reduced.metadata.laneSpacing).toBe(40);
    const overlaid = buildStreamChartView("s", h, undefined, first, {
      mode: "overlaid",
      gain: 4,
    })!;
    expect(overlaid.metadata.laneSpacing).toBe(0);
    expect(overlaid.data[1]).toBe(h.values[0]);
  });

  it("pins stacked lanes to the displayed revision and leaves overlays auto-ranged", () => {
    const h = history();
    h.category = "eeg";
    h.values = [
      [0, 10],
      [0, 10],
      [0, 10],
    ];
    const displayed = buildStreamChartView("s", h)!;
    const range = displayed.options.scales?.y?.range;
    if (typeof range !== "function") throw new Error("Expected a y range");
    const yRange = () => range({} as uPlot, 0, 0, "y");
    expect(yRange()).toEqual([-20, 60]);
    displayed.inspection.freeze(displayed.metadata);
    h.values = [
      [0, 100],
      [0, 100],
      [0, 100],
    ];
    const pending = buildStreamChartView("s", h, undefined, displayed)!;
    expect(yRange()).toEqual([-20, 60]);
    pending.inspection.resume(pending.metadata);
    expect(yRange()).toEqual([-200, 600]);
    h.values = [[], [], []];
    h.timestamps = [];
    buildStreamChartView("s", h, undefined, pending);
    expect(yRange()).toEqual([-1, 3]);
    h.category = "numeric";
    expect(buildStreamChartView("s", h)?.options.scales?.y).toBeUndefined();
  });

  it("spreads chunk-stamped regular samples back to the previous chunk", () => {
    const h = history();
    h.nominalSrate = 1000;
    // Two 3-sample chunks, each stamped within microseconds (like OpenSignals).
    h.timestamps = [
      10.000001, 10.000002, 10.000003, 10.003001, 10.003002, 10.003003,
    ];
    h.values = h.channel_labels.map(() => [1, 2, 3, 4, 5, 6]);
    const before = structuredClone(h);
    const view = buildStreamChartView("s", h)!;
    expect(view.data[0]).toBeInstanceOf(Float64Array);
    const times = Array.from(view.data[0]);
    expect(times.at(-1)).toBe(10.003003);
    times.forEach((time, index) =>
      expect(time).toBeCloseTo(10.003003 - (5 - index) * 0.001, 9),
    );
    expect(view.metadata.newestTimestamp).toBe(10.003003);
    expect(axisValues(view, 0, [times[0], times[5]])).toEqual(["-0.005", "0"]);
    expect(view.data[1]).toBe(h.values[0]);
    expect(h).toEqual(before);
  });

  it("keeps real gaps in regular streams and raw times for irregular ones", () => {
    const h = history();
    h.nominalSrate = 100;
    h.timestamps = [0, 0.01, 0.02, 5, 5.01, 5.02];
    h.values = h.channel_labels.map(() => [1, 2, 3, 4, 5, 6]);
    const gapped = Array.from(buildStreamChartView("s", h)!.data[0]);
    [0, 0.01, 0.02, 5, 5.01, 5.02].forEach((time, index) =>
      expect(gapped[index]).toBeCloseTo(time, 9),
    );
    for (const rate of [0, undefined]) {
      h.nominalSrate = rate;
      expect(buildStreamChartView("s", h)?.data[0]).toBe(h.timestamps);
    }
    h.nominalSrate = 100;
    h.timestamps = [5];
    h.values = h.channel_labels.map(() => [1]);
    expect(buildStreamChartView("s", h)?.data[0]).toBe(h.timestamps);
  });

  it("keeps the timestamps of a source slower than it declares, without false gaps", () => {
    const h = history();
    // Declares 250 Hz but sleeps between samples, so it delivers 200 Hz.
    h.nominalSrate = 250;
    h.timestamps = Array.from(
      { length: 401 },
      (_, index) => 100 + index * 0.005,
    );
    h.values = h.channel_labels.map(() =>
      h.timestamps.map((_, index) => index),
    );
    const times = Array.from(buildStreamChartView("s", h)!.data[0]);
    h.timestamps.forEach((time, index) =>
      expect(times[index]).toBeCloseTo(time, 9),
    );
  });

  it("spreads chunks from a source slower than it declares over the time between them", () => {
    const h = history();
    // Declares 1000 Hz but delivers 500 Hz: 3-sample chunks every 6 ms.
    h.nominalSrate = 1000;
    h.timestamps = Array.from(
      { length: 300 },
      (_, index) => 50 + Math.floor(index / 3) * 0.006 + (index % 3) * 1e-6,
    );
    h.values = h.channel_labels.map(() =>
      h.timestamps.map((_, index) => index),
    );
    const times = Array.from(buildStreamChartView("s", h)!.data[0]);
    expect(times.at(-1)).toBe(h.timestamps.at(-1));
    // Evenly 2 ms apart throughout, the oldest chunk included.
    for (let index = 1; index < times.length; index++) {
      expect(times[index] - times[index - 1]).toBeCloseTo(0.002, 9);
    }
  });

  it("draws a chunk after a long pause at the nominal period, leaving the pause visible", () => {
    const h = history();
    h.nominalSrate = 1000;
    h.timestamps = [1.000001, 1.000002, 1.000003, 2.000001, 2.000002, 2.000003];
    h.values = h.channel_labels.map(() => [1, 2, 3, 4, 5, 6]);
    const times = Array.from(buildStreamChartView("s", h)!.data[0]);
    [0.998003, 0.999003, 1.000003, 1.998003, 1.999003, 2.000003].forEach(
      (time, index) => expect(times[index]).toBeCloseTo(time, 9),
    );
  });

  it("labels raw x ticks relative to the newest retained sample, even outside a zoom", () => {
    const h = history();
    h.timestamps = [1000.1, 1001.1];
    const first = buildStreamChartView("s", h)!;
    expect(axisValues(first, 0, [1000.1, 1000.6, 1001.1])).toEqual([
      "-1",
      "-0.5",
      "0",
    ]);
    expect(first.data[0]).toBe(h.timestamps);
    expect(first.options.scales?.x.time).toBe(false);
    expect(first.options.cursor?.drag).toEqual({
      x: true,
      y: false,
      setScale: true,
    });
    h.timestamps.push(1002.1);
    const appended = buildStreamChartView("s", h, undefined, first)!;
    expect(appended.options).toBe(first.options);
    expect(axisValues(first, 0, [1000.1, 1001.1])).toEqual(["-2", "-1"]);
    const replacement = { ...h, timestamps: [2000, 2001] };
    const replaced = buildStreamChartView(
      "s",
      replacement,
      undefined,
      appended,
    )!;
    expect(replaced.options).toBe(first.options);
    expect(axisValues(first, 0, [2000, 2001])).toEqual(["-1", "0"]);
    replacement.timestamps.length = 0;
    buildStreamChartView("s", replacement, undefined, replaced);
    expect(axisValues(first, 0, [0, 1])).toEqual(["0", "1"]);
  });

  it("spans the newest WINDOW_SECONDS while live and a selection while inspecting", () => {
    // uPlot proposes null bounds when there is no data, despite its types.
    const none = null as unknown as number;
    const h = { ...history(), timestamps: [100, 103.5] };
    const view = buildStreamChartView("s", h)!;
    // A short history fills in from the right of the full window.
    const oldest = 103.5 - WINDOW_SECONDS;
    expect(timeRange(view, 100, 103.5)).toEqual([oldest, 103.5]);
    expect(timeRange(view, none, none)).toEqual([none, none]);
    view.inspection.freeze(view.metadata);
    expect(timeRange(view, 101, 102)).toEqual([101, 102]);
    view.inspection.resume();
    expect(timeRange(view, 100, 103.5)).toEqual([oldest, 103.5]);
  });

  it("ticks whole steps back from the newest sample, so labels and grid hold still", () => {
    const h = history();
    h.timestamps = [90.3, 100.3];
    const view = buildStreamChartView("s", h)!;
    const [min, max] = timeRange(view, 90.3, 100.3);
    const ticks = timeTicks(view, min!, max!, 2);
    const labels = ["-10", "-8", "-6", "-4", "-2", "0"];
    expect(axisValues(view, 0, ticks)).toEqual(labels);

    // A newer sample carries every tick along with it.
    h.timestamps = [90.8, 100.8];
    const latest = buildStreamChartView("s", h, undefined, view)!;
    const moved = timeTicks(latest, 90.8, 100.8, 2);
    expect(axisValues(latest, 0, moved)).toEqual(labels);
    moved.forEach((tick, i) => expect(tick).toBeCloseTo(ticks[i] + 0.5, 9));

    // A zoom counts from the pinned newest sample, even when it is off screen.
    latest.inspection.freeze(latest.metadata);
    const zoomed = timeTicks(latest, 93, 97.5, 1);
    expect(axisValues(latest, 0, zoomed)).toEqual(["-7", "-6", "-5", "-4"]);
    expect(timeTicks(latest, 90, 100, 0)).toEqual([]);
    expect(timeTicks(latest, NaN, 100, 1)).toEqual([]);
  });

  it("replaces options when stream, ordered layout, or selected indices change", () => {
    const h = history();
    const first = buildStreamChartView("s", h);
    const switched = buildStreamChartView("other", h, undefined, first);
    expect(switched?.options).not.toBe(first?.options);
    expect(switched?.key).not.toBe(first?.key);
    const filtered = buildStreamChartView("s", h, selection(h, [1]), first);
    expect(filtered?.options).not.toBe(first?.options);
    expect(filtered?.key).not.toBe(first?.key);
    h.channel_labels.reverse();
    const reordered = buildStreamChartView("s", h, undefined, first);
    expect(reordered?.options).not.toBe(first?.options);
    expect(reordered?.key).not.toBe(first?.key);
  });

  it("safely represents empty, zero-channel, and all-hidden numeric histories", () => {
    const h = history();
    const hidden = buildStreamChartView("s", h, selection(h, [0, 1, 2]));
    expect(hidden?.data).toEqual([h.timestamps]);
    expect(hidden?.options.series).toHaveLength(1);
    h.timestamps = [];
    h.values = [[], [], []];
    expect(buildStreamChartView("s", h)?.data).toEqual([[], [], [], []]);
    h.channel_labels = [];
    h.values = [];
    expect(buildStreamChartView("s", h)?.data).toEqual([[]]);
  });

  it("does not produce a numeric chart for marker streams", () => {
    const h = history();
    h.category = "marker";
    expect(buildStreamChartView("s", h)).toBeUndefined();
  });
});

describe("buildMarkerEvents", () => {
  it("filters by original channelIndex and sorts newest first with stable ties", () => {
    const h = history();
    h.category = "marker";
    h.markers = [
      { timestamp: 2, value: "first tie", channelIndex: 2 },
      { timestamp: 4, value: "hidden", channelIndex: 0 },
      { timestamp: 1, value: "oldest", channelIndex: 2 },
      { timestamp: 2, value: "second tie", channelIndex: 2 },
      { timestamp: 3, value: 123, channelIndex: 2 },
    ];
    const events = buildMarkerEvents(h, selection(h, [0, 1]));
    expect(events.map((event) => event.value)).toEqual([
      123,
      "first tie",
      "second tie",
      "oldest",
    ]);
    expect(events[1]).toBe(h.markers[0]);
  });

  it("handles empty or hidden markers and zero channels", () => {
    const h = history();
    expect(buildMarkerEvents(h)).toEqual([]);
    h.markers = [{ timestamp: 1, value: "start", channelIndex: 0 }];
    expect(buildMarkerEvents(h, selection(h, [0, 1, 2]))).toEqual([]);
    expect(buildMarkerEvents(h)).toEqual(h.markers);
    h.channel_labels = [];
    expect(buildMarkerEvents(h)).toEqual([]);
  });
});

it("does not mutate history, metadata, or immutable visibility snapshots", () => {
  const h = history();
  h.category = "eeg";
  h.markers = [
    { timestamp: 1, value: "old", channelIndex: 0 },
    { timestamp: 2, value: "new", channelIndex: 2 },
  ];
  const before = structuredClone(h);
  const visible = selection(h, [1]);
  const metadata = { channel_units: ["V", "V", "V"] };
  Object.freeze(metadata.channel_units);
  Object.freeze(metadata);
  Object.freeze(h.channel_labels);
  Object.freeze(h.timestamps);
  h.values.forEach(Object.freeze);
  Object.freeze(h.values);
  Object.freeze(h.latest);
  h.markers.forEach(Object.freeze);
  Object.freeze(h.markers);
  Object.freeze(h);
  buildChannelReadings(h, visible, metadata);
  buildStreamChartView("s", h, visible);
  buildMarkerEvents(h, visible);
  expect(h).toEqual(before);
  expect(visible?.visibleIndices).toEqual([0, 2]);
  expect(metadata.channel_units).toEqual(["V", "V", "V"]);
});
