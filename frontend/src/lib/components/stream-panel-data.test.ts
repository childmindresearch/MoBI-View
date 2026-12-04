/** Behavioral coverage for stream-panel projections over mutable retained data. */

import { get } from "svelte/store";
import { describe, expect, it } from "vitest";

import { createChannelVisibilityStore } from "$lib/stores/channel-visibility";
import type { StreamHistory } from "$lib/stores/streams";
import { channelColor } from "$lib/stream-colors";

import {
  buildChannelReadings,
  buildMarkerEvents,
  buildStreamChartView,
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
});

describe("buildStreamChartView", () => {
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
    replacement.category = "eeg";
    const next = buildStreamChartView("s", replacement, undefined, first);
    expect(next?.options).toBe(first?.options);
    expect(next?.data[1]).toBe(replacement.values[0]);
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
