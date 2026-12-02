/** Pure panel projections; retained history columns remain owned by the store. */

import type { AlignedData, Options } from "uplot";

import type { SampleValue, StreamData } from "$lib/protocol";
import type { StreamChannelVisibility } from "$lib/stores/channel-visibility";
import type { StreamHistory, StreamMarker } from "$lib/stores/streams";
import { channelColor } from "$lib/stream-colors";

/** One control/readout, always indexed by its position in the original layout. */
export interface ChannelReading {
  channelIndex: number;
  label: string;
  color: string;
  visible: boolean;
  value: SampleValue | null;
  unit: string | undefined;
}

/** Fresh outer data array with raw columns and options stable for its key. */
export interface StreamChartView {
  name: string;
  key: string;
  data: AlignedData;
  options: Options;
}

/** A pending layout sync must not apply indices from an older ordered layout. */
function visibleIndices(
  history: StreamHistory,
  visibility: StreamChannelVisibility | undefined,
): readonly number[] {
  const labels = history.channel_labels;
  return visibility !== undefined &&
    visibility.channelLabels.length === labels.length &&
    visibility.channelLabels.every((label, index) => label === labels[index])
    ? visibility.visibleIndices
    : labels.map((_, index) => index);
}

/**
 * Projects all controls, including hidden channels, from retained latest values.
 * Missing/nonfinite readings use null; absent units remain undefined.
 */
export function buildChannelReadings(
  history: StreamHistory,
  visibility?: StreamChannelVisibility,
  metadata?: Pick<StreamData, "channel_units">,
): ChannelReading[] {
  const visible = new Set(visibleIndices(history, visibility));
  return history.channel_labels.map((label, channelIndex) => {
    const value = history.latest[channelIndex];
    return {
      channelIndex,
      label,
      color: channelColor(channelIndex),
      visible: visible.has(channelIndex),
      value:
        typeof value === "string" ||
        (typeof value === "number" && Number.isFinite(value))
          ? value
          : null,
      unit: metadata?.channel_units?.[channelIndex],
    };
  });
}

/**
 * Selects numeric columns without copying buffers. Call on each history revision;
 * only stream, ordered layout, or selection changes replace previous options.
 * Missing/stale visibility shows all channels; marker histories have no chart.
 */
export function buildStreamChartView(
  name: string,
  history: StreamHistory,
  visibility?: StreamChannelVisibility,
  previous?: StreamChartView,
): StreamChartView | undefined {
  if (history.category === "marker") return undefined;
  const indices = visibleIndices(history, visibility);
  const labels = history.channel_labels;
  const key = JSON.stringify([name, labels, indices]);
  const options: Options =
    previous?.key === key
      ? previous.options
      : {
          width: 760,
          height: 300,
          // LSL timestamps are sender seconds, not wall-clock dates.
          scales: { x: { time: false } },
          series: [
            { label: `${name} time (s)` },
            ...indices.map((channelIndex) => ({
              label: labels[channelIndex],
              stroke: channelColor(channelIndex),
              width: 1.5,
            })),
          ],
          axes: [{ label: "time (s)" }, { label: "amplitude" }],
          legend: { show: false },
        };
  return {
    name,
    key,
    data: [
      history.timestamps,
      ...indices.map((index) => history.values[index]),
    ],
    options,
  };
}

/**
 * Returns visible events newest-first without reordering retained history.
 * Equal timestamps keep retained order; event objects themselves are shared.
 */
export function buildMarkerEvents(
  history: StreamHistory,
  visibility?: StreamChannelVisibility,
): StreamMarker[] {
  const visible = new Set(visibleIndices(history, visibility));
  return history.markers
    .filter((event) => visible.has(event.channelIndex))
    .sort((a, b) => b.timestamp - a.timestamp);
}
