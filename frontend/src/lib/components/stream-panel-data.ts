/** Panel projections; retained history columns remain owned by the store. */

import type uPlot from "uplot";
import type { AlignedData, Options } from "uplot";

import type { SampleValue, StreamData } from "$lib/protocol";
import type { StreamChannelVisibility } from "$lib/stores/channel-visibility";
import {
  MAX_POINTS,
  WINDOW_SECONDS,
  type StreamHistory,
  type StreamMarker,
} from "$lib/stores/streams";
import { channelColor, GRAYSCALE_COLOR } from "$lib/stream-colors";

/** One control/readout, always indexed by its position in the original layout. */
export interface ChannelReading {
  channelIndex: number;
  label: string;
  color: string;
  visible: boolean;
  value: SampleValue | null;
  unit: string | undefined;
}

/** EEG presentation; other numeric streams always retain their raw overlay. */
export type StreamChartMode = "stacked" | "overlaid";

/** A stream's display choices for `buildStreamChartView`; each is optional. */
export interface StreamChartDisplay {
  /** EEG presentation; stacked unless given. */
  mode?: StreamChartMode;
  /** Stacked amplitude multiplier: 2 halves the lane spacing. Defaults to 1. */
  gain?: number;
  /** Refit request; a new value refits held stacked lanes. Defaults to 0. */
  fit?: number;
  /** The shorter overview chart, with thinner stacked lanes. */
  compact?: boolean;
  /** Draws every EEG trace in one gray. */
  grayscale?: boolean;
}

/** Immutable axis semantics belonging to exactly one projected data revision. */
export interface StreamChartMetadata {
  readonly newestTimestamp: number;
  readonly baselineLabels: readonly (readonly [number, string])[];
  /** Stacked distance between adjacent baselines in data units; 0 if overlaid. */
  readonly laneSpacing: number;
}

/**
 * Stacked lane spacing, in typical-channel standard deviations, at gain 1.
 * About 95% of a typical channel's samples then stay inside its own lane.
 */
const LANE_STANDARD_DEVIATIONS = 4;

/**
 * Seconds of retained data a stacked lane scale must cover before it is held.
 * Until then it is refitted on every revision, so the first lanes are not sized
 * from a handful of samples. Reaching the `MAX_POINTS` row cap also settles it,
 * for streams fast enough to hit the cap sooner.
 */
const FIT_SECONDS = 2;

/**
 * A chunk of a regular stream's samples is spread over the time since the
 * previous chunk unless that time exceeds what the chunk needs at the nominal
 * period by more than this many seconds (or nominal periods, if longer). The
 * excess then stays a visible gap: dropped samples or a paused source.
 */
const MIN_GAP_SECONDS = 0.2;
const MIN_GAP_PERIODS = 8;

/**
 * Chart heights in pixels. A stacked chart grows by one lane per visible
 * channel, plus room for the time axis; compact (overview) charts use thinner
 * lanes so a whole EEG montage fits on screen beside the other streams.
 */
const CHART_HEIGHT = 450;
const LANE_HEIGHT = 60;
const COMPACT_CHART_HEIGHT = 260;
const COMPACT_LANE_HEIGHT = 16;
const AXIS_HEIGHT = 80;

/**
 * Y-axis width estimate, in pixels: room for tick marks and the gap beside
 * them, plus a generous width per character of uPlot's 12px axis font. The
 * axis never gets narrower than uPlot's default.
 */
const AXIS_TICK_SPACE = 18;
const AXIS_CHAR_WIDTH = 7;
const MIN_AXIS_SIZE = 50;

/** Stable lifecycle shared with axis callbacks; retains no sample columns. */
export interface StreamChartInspection {
  /** Pin the displayed revision on first inspection; repeated freezes are ignored. */
  freeze(metadata: StreamChartMetadata): void;
  /** Unpin using current prop metadata, or the latest projected metadata if omitted. */
  resume(metadata?: StreamChartMetadata): void;
}

/** Fresh outer data array with projected columns and options stable for its key. */
export interface StreamChartView {
  name: string;
  key: string;
  data: AlignedData;
  options: Options;
  metadata: StreamChartMetadata;
  inspection: StreamChartInspection;
}

/**
 * The typical channel spread that sizes stacked lanes. It is refitted on each
 * revision until settled, then held so drawn traces keep their size until a
 * caller requests another fit.
 */
interface LaneScale {
  /** Median channel standard deviation in data units; 0 if none varies. */
  readonly spread: number;
  /** The fit request this scale answers. */
  readonly fit: number;
  /** Whether the scale is held rather than refitted on every revision. */
  readonly settled: boolean;
}

/** Only active and latest pending metadata survive ordinary projection updates. */
interface ChartProjectionState {
  current: StreamChartMetadata;
  pending: StreamChartMetadata;
  frozen: boolean;
  inspection: StreamChartInspection;
  /** The stream layout, mode, and selection its lanes belong to; not colors. */
  readonly lanes: string;
  /**
   * Stacked views only; kept for as long as the options are reused, and
   * carried into new options that change colors only.
   */
  scale?: LaneScale;
}

// Keep callback state private and collect it when its options are no longer used.
const projectionStates = new WeakMap<Options, ChartProjectionState>();

/** Callers retain the displayed view's metadata alongside its applied data. */
function createProjectionState(
  metadata: StreamChartMetadata,
  lanes: string,
): ChartProjectionState {
  const state: ChartProjectionState = {
    current: metadata,
    pending: metadata,
    frozen: false,
    lanes,
    inspection: {
      freeze(displayed) {
        if (state.frozen) return;
        state.frozen = true;
        state.current = displayed;
      },
      resume(current = state.pending) {
        state.frozen = false;
        state.current = current;
      },
    },
  };
  return state;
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
 * Missing/nonfinite readings use null; absent units remain undefined. An EEG
 * stream shown in `grayscale` gives every channel the gray its traces use.
 */
export function buildChannelReadings(
  history: StreamHistory,
  visibility?: StreamChannelVisibility,
  metadata?: Pick<StreamData, "channel_units">,
  grayscale = false,
): ChannelReading[] {
  const visible = new Set(visibleIndices(history, visibility));
  const gray = grayscale && history.category === "eeg";
  return history.channel_labels.map((label, channelIndex) => {
    const value = history.latest[channelIndex];
    return {
      channelIndex,
      label,
      color: gray ? GRAYSCALE_COLOR : channelColor(channelIndex),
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
 * Measures the rate a numeric stream delivered over its retained window.
 *
 * @param history - Retained history; marker histories keep no row timestamps.
 * @returns Rows per second across the retained timestamps, or undefined when
 *   fewer than two rows span a positive time.
 */
export function measureRate(history: StreamHistory): number | undefined {
  const { timestamps } = history;
  const span = (timestamps.at(-1) ?? 0) - (timestamps[0] ?? 0);
  return timestamps.length > 1 && span > 0
    ? (timestamps.length - 1) / span
    : undefined;
}

/**
 * Spaces a regular stream's retained samples for display.
 *
 * Many LSL sources stamp a whole chunk of samples at almost the same instant
 * (OpenSignals stamps ~150 samples within a millisecond, then nothing for
 * ~150 ms), so raw timestamps draw each chunk as a vertical bar. Samples
 * stamped less than half a nominal period apart form one chunk, spread evenly
 * back from its newest timestamp to the previous chunk's newest, so the trace
 * stays continuous at whatever rate the source really delivers. When spreading
 * would hide a pause longer than the gap threshold, the chunk is drawn at the
 * nominal period, ending at its timestamp, and the pause stays visible. The
 * oldest retained chunk takes the spacing of the chunk after it.
 *
 * Samples stamped further apart keep their own timestamps. The declared rate
 * is not assumed exact: counting back from the newest sample by the nominal
 * period would drift from a source that runs slower than it declares, such as
 * one pacing samples with sleep, and break its trace into false gaps.
 * Irregular streams keep raw timestamps.
 *
 * @param history - Retained history; its timestamp column is not modified.
 * @returns Display x values, or the raw timestamp column when not regular.
 */
function displayTimestamps(history: StreamHistory): number[] | Float64Array {
  const { timestamps, nominalSrate } = history;
  const count = timestamps.length;
  if (
    nominalSrate === undefined ||
    !Number.isFinite(nominalSrate) ||
    nominalSrate <= 0 ||
    count < 2
  ) {
    return timestamps;
  }
  const period = 1 / nominalSrate;
  const gap = Math.max(MIN_GAP_SECONDS, MIN_GAP_PERIODS * period);
  const times = new Float64Array(count);
  let spacing = period;
  // Newest chunk first; a sample stamped on its own is a chunk of one.
  for (let end = count - 1; end >= 0; ) {
    let start = end;
    while (
      start > 0 &&
      timestamps[start] - timestamps[start - 1] < period / 2
    ) {
      start--;
    }
    const size = end - start + 1;
    if (start > 0) {
      const span = timestamps[end] - timestamps[start - 1];
      spacing = span - size * period > gap ? period : span / size;
    }
    // Offsets from the chunk's newest timestamp avoid accumulating rounding.
    for (let index = end; index >= start; index--) {
      times[index] = timestamps[end] - (end - index) * spacing;
    }
    end = start - 1;
  }
  return times;
}

/**
 * Measures one channel's finite values for centering and lane sizing.
 *
 * @param values - A retained channel column; non-finite values are ignored.
 * @returns The mean (0 when empty) and population standard deviation.
 */
function channelSpread(values: readonly number[]): {
  center: number;
  spread: number;
} {
  let count = 0;
  let sum = 0;
  for (const value of values) {
    if (Number.isFinite(value)) {
      count += 1;
      sum += value;
    }
  }
  if (count === 0) return { center: 0, spread: 0 };
  let center = sum / count;
  if (!Number.isFinite(center)) {
    // Huge finite values can overflow the sum; dividing first cannot.
    center = 0;
    for (const value of values)
      if (Number.isFinite(value)) center += value / count;
  }
  let squares = 0;
  for (const value of values)
    if (Number.isFinite(value)) squares += (value - center) ** 2;
  // An overflowed spread is non-finite and ignored when choosing the scale.
  return { center, spread: Math.sqrt(squares / count) };
}

/**
 * Median of positive finite spreads, so flat channels (triggers, unused
 * accelerometers) and a few railing electrodes cannot set every lane's scale.
 *
 * @param spreads - Per-channel standard deviations.
 * @returns The typical spread, or 0 when no channel varies.
 */
function typicalSpread(spreads: readonly number[]): number {
  const varying = spreads
    .filter((spread) => spread > 0 && Number.isFinite(spread))
    .sort((a, b) => a - b);
  if (varying.length === 0) return 0;
  const middle = Math.floor(varying.length / 2);
  return varying.length % 2 === 1
    ? varying[middle]
    : varying[middle - 1] / 2 + varying[middle] / 2;
}

/**
 * Builds a chart column in which missing (non-finite) values are null gaps.
 *
 * uPlot skips null when autoscaling and leaves a gap for it, but treats NaN as
 * a value: each series' range starts from the window's first non-null value,
 * so a NaN there makes the whole y range NaN and nothing is drawn. Streams that
 * often miss values, such as gaze during blinks, then blank in and out.
 *
 * @param values - A store-owned column; it is never modified.
 * @param project - Maps each finite value. Without it, a column with no
 *   missing values is returned as is rather than copied.
 * @returns The column itself, a projected copy, or a copy with null gaps.
 */
function chartColumn(
  values: number[],
  project?: (value: number) => number,
): Float64Array | (number | null)[] {
  if (values.every((value) => Number.isFinite(value))) {
    return project ? Float64Array.from(values, project) : values;
  }
  return values.map((value) =>
    Number.isFinite(value) ? (project ? project(value) : value) : null,
  );
}

/**
 * Selects the column drawn in a channel's stacked lane and the value placed on
 * its baseline. Ingested EEG histories carry high-passed columns, which are
 * already centred and never change once computed, so drawn traces stay put.
 * Caller-supplied histories without them are centred on their window mean.
 *
 * @param history - Retained history supplying the lane columns.
 * @param channelIndex - Original channel index.
 * @returns The lane's column and its baseline value.
 */
function laneSource(
  history: StreamHistory,
  channelIndex: number,
): { values: number[]; center: number } {
  const highPassed = history.highPassed?.[channelIndex];
  if (highPassed) return { values: highPassed, center: 0 };
  const values = history.values[channelIndex];
  return { values, center: channelSpread(values).center };
}

/**
 * Measures the typical spread of the visible lanes.
 *
 * @param history - Retained history supplying lane columns and timestamps.
 * @param indices - Visible original channel indices.
 * @param fit - The fit request being answered.
 * @returns A scale, settled once some lane varies and the data covers
 *   `FIT_SECONDS` or a full window.
 */
function fitLaneScale(
  history: StreamHistory,
  indices: readonly number[],
  fit: number,
): LaneScale {
  const spread = typicalSpread(
    indices.map(
      (index) => channelSpread(laneSource(history, index).values).spread,
    ),
  );
  const { timestamps } = history;
  const covered =
    timestamps.length >= MAX_POINTS ||
    (timestamps.at(-1) ?? 0) - (timestamps[0] ?? 0) >= FIT_SECONDS;
  return { spread, fit, settled: spread > 0 && covered };
}

/**
 * Places visible EEG channels on descending baselines without changing
 * store-owned columns or readings.
 *
 * Traces are not clipped to their lanes: a large excursion, such as a blink or
 * a railing electrode, draws over its neighbours instead of flattening at their
 * baselines. Missing samples are null gaps.
 *
 * @param history - Retained history supplying labels and lane columns.
 * @param indices - Visible original channel indices, top to bottom.
 * @param spacing - Distance between adjacent baselines, in data units.
 * @param baselineLabels - Receives each baseline and its channel label.
 * @returns One projected column per visible channel.
 */
function stackedColumns(
  history: StreamHistory,
  indices: readonly number[],
  spacing: number,
  baselineLabels: Map<number, string>,
): (Float64Array | (number | null)[])[] {
  return indices.map((channelIndex, visibleIndex) => {
    const baseline = (indices.length - 1 - visibleIndex) * spacing;
    const { values, center } = laneSource(history, channelIndex);
    baselineLabels.set(baseline, history.channel_labels[channelIndex]);
    return chartColumn(values, (value) => baseline + (value - center));
  });
}

/**
 * Pins stacked lanes so they stay put between revisions, leaving one spacing
 * beyond the outermost baselines; larger excursions there leave the plot.
 *
 * @param metadata - The metadata of the displayed revision.
 * @returns The y-scale bounds.
 */
function stackedRange(metadata: StreamChartMetadata): [number, number] {
  const spacing = metadata.laneSpacing > 0 ? metadata.laneSpacing : 1;
  return [-spacing, metadata.baselineLabels.length * spacing];
}

/**
 * Shows the newest `WINDOW_SECONDS` while live, so every stream spans the same
 * time whatever its rate; a stream that has sent less fills in from the right.
 * An inspection keeps the range the user selected.
 *
 * @param frozen - Whether an inspection pins the chart.
 * @param min - The lower bound uPlot proposes: the data's, or a selection's.
 * @param max - The matching upper bound; not finite when there is no data.
 * @returns The x-scale bounds.
 */
function timeRange(
  frozen: boolean,
  min: number,
  max: number,
): [number, number] {
  return frozen || !Number.isFinite(max)
    ? [min, max]
    : [max - WINDOW_SECONDS, max];
}

/**
 * Widens a y axis to fit its longest tick label. uPlot's fixed default clips
 * large values such as `100,000,000` and runs them into the axis title.
 *
 * @param _chart - The chart being laid out.
 * @param values - Formatted tick labels; null before the first layout.
 * @returns The axis width in pixels.
 */
function yAxisSize(_chart: uPlot, values: string[] | null): number {
  const longest = Math.max(0, ...(values ?? []).map((value) => value.length));
  return Math.max(MIN_AXIS_SIZE, AXIS_TICK_SPACE + longest * AXIS_CHAR_WIDTH);
}

/**
 * Places time ticks at whole increments back from the newest sample, so labels
 * read 0, -1, -2 ... and gridlines hold still while traces scroll past them.
 *
 * @param newest - Newest timestamp of the displayed revision.
 * @param min - Scale minimum.
 * @param max - Scale maximum.
 * @param increment - Tick spacing uPlot chose for the axis's width.
 * @returns Ascending ticks within the scale.
 */
function timeSplits(
  newest: number,
  min: number,
  max: number,
  increment: number,
): number[] {
  if (!(increment > 0) || ![newest, min, max].every(Number.isFinite)) return [];
  // Tolerate rounding, so ticks exactly on the scale's edges are kept.
  const oldest = Math.floor((newest - min) / increment + 1e-9);
  const latest = Math.ceil((newest - max) / increment - 1e-9);
  const splits: number[] = [];
  for (let steps = oldest; steps >= latest; steps--) {
    splits.push(newest - steps * increment);
  }
  return splits;
}

/**
 * Projects a numeric stream's retained history for uPlot. Marker histories have
 * no chart; missing or stale visibility shows every channel.
 *
 * Overlaid traces share the store's columns unless values are missing; missing
 * values are always null gaps, never NaN. EEG is stacked unless `display.mode`
 * says otherwise. Stacked lanes are sized from the visible lanes until the
 * scale settles, then held, so drawn traces neither move nor stretch as data
 * arrives; a new `fit` refits them, and `gain` rescales them without a refit.
 * `grayscale` draws every EEG trace in one gray and keeps the held lanes, so
 * traces keep their size. A `compact` view is shorter, with thinner lanes.
 *
 * Options are reused until the stream, its layout generation or category, the
 * EEG mode, the selection, `compact`, or `grayscale` changes; gain and data
 * changes keep them. Each view carries immutable metadata for its data, which
 * the axis callbacks read. The chart wrapper freezes the displayed metadata
 * before an inspection snapshot, and resumes with current metadata before
 * showing live data, a clear, or a rebuild.
 *
 * Regular streams (a positive `nominalSrate`) spread chunk-stamped samples
 * evenly and keep other samples' timestamps; irregular streams use raw
 * timestamps. Live charts span the newest `WINDOW_SECONDS`, with time ticks at
 * whole steps back from the newest sample; an inspection keeps the range the
 * user selected.
 */
export function buildStreamChartView(
  name: string,
  history: StreamHistory,
  visibility?: StreamChannelVisibility,
  previous?: StreamChartView,
  display: StreamChartDisplay = {},
): StreamChartView | undefined {
  if (history.category === "marker") return undefined;
  const {
    mode = "stacked",
    gain = 1,
    fit = 0,
    compact = false,
    grayscale = false,
  } = display;
  const indices = visibleIndices(history, visibility);
  const labels = history.channel_labels;
  const stacked = history.category === "eeg" && mode === "stacked";
  const gray = grayscale && history.category === "eeg";
  const lanes = JSON.stringify([
    name,
    history.layoutGeneration,
    history.category,
    labels,
    stacked ? "stacked" : "overlaid",
    indices,
    compact,
  ]);
  const key = JSON.stringify([lanes, gray]);
  const baseHeight = compact ? COMPACT_CHART_HEIGHT : CHART_HEIGHT;
  const laneHeight = compact ? COMPACT_LANE_HEIGHT : LANE_HEIGHT;
  const previousProjection = previous && projectionStates.get(previous.options);
  const previousState = previous?.key === key ? previousProjection : undefined;
  // New options that only change colors keep the lanes on screen.
  const held =
    previousProjection?.lanes === lanes ? previousProjection.scale : undefined;
  const scale = !stacked
    ? undefined
    : held?.settled && held.fit === fit
      ? held
      : fitLaneScale(history, indices, fit);
  const baselineLabels = new Map<number, string>();
  let spacing = 0;
  let columns: (Float64Array | (number | null)[])[];
  if (scale) {
    const scaled =
      (scale.spread * LANE_STANDARD_DEVIATIONS) /
      (gain > 0 && Number.isFinite(gain) ? gain : 1);
    spacing = scaled > 0 && Number.isFinite(scaled) ? scaled : 1;
    columns = stackedColumns(history, indices, spacing, baselineLabels);
  } else {
    columns = indices.map((index) => chartColumn(history.values[index]));
  }
  const metadata: StreamChartMetadata = Object.freeze({
    newestTimestamp: history.timestamps.at(-1) ?? 0,
    baselineLabels: Object.freeze(
      Array.from(baselineLabels, (entry) => Object.freeze(entry)),
    ),
    laneSpacing: spacing,
  });
  const state = previousState ?? createProjectionState(metadata, lanes);
  state.scale = scale;
  state.pending = metadata;
  if (!state.frozen) state.current = metadata;
  const options: Options =
    previousState && previous
      ? previous.options
      : {
          width: 760,
          height: stacked
            ? Math.max(baseHeight, indices.length * laneHeight + AXIS_HEIGHT)
            : baseHeight,
          scales: {
            // LSL timestamps are sender seconds, not wall-clock dates.
            x: {
              time: false,
              range: (_chart, min, max) => timeRange(state.frozen, min, max),
            },
            ...(stacked && {
              y: { range: () => stackedRange(state.current) },
            }),
          },
          cursor: { drag: { x: true, y: false, setScale: true } },
          series: [
            { label: `${name} time (s)` },
            ...indices.map((channelIndex) => ({
              label: labels[channelIndex],
              stroke: gray ? GRAYSCALE_COLOR : channelColor(channelIndex),
              width: 1.5,
            })),
          ],
          axes: [
            {
              label: "time (s)",
              splits: (_chart, _axis, min, max, increment) =>
                timeSplits(state.current.newestTimestamp, min, max, increment),
              // Round display noise from subtracting fractional sender timestamps.
              values: (_chart, splits) =>
                splits.map((tick) =>
                  String(
                    Number((tick - state.current.newestTimestamp).toFixed(6)),
                  ),
                ),
            },
            stacked
              ? {
                  label: "channel",
                  size: yAxisSize,
                  splits: (_chart, _axis, min, max) =>
                    state.current.baselineLabels
                      .map(([baseline]) => baseline)
                      .reverse()
                      .filter((baseline) => baseline >= min && baseline <= max),
                  values: (_chart, splits) =>
                    splits.map(
                      (tick) =>
                        state.current.baselineLabels.find(
                          ([baseline]) => baseline === tick,
                        )?.[1] ?? "",
                    ),
                }
              : { label: "amplitude", size: yAxisSize },
          ],
          // setData alone can skip axis callbacks when the scale bounds are equal.
          hooks: { setData: [(chart) => chart.redraw(false, true)] },
          legend: { show: false },
        };
  projectionStates.set(options, state);
  return {
    name,
    key,
    data: [displayTimestamps(history), ...columns],
    options,
    metadata,
    inspection: state.inspection,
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
