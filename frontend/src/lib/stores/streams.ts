/**
 * Live data aggregated from a WebSocket connection store's decoded messages.
 *
 * `streamHistory` is a plain, non-reactive `Map` holding a bounded rolling
 * window per stream (numeric rows or marker events); it is updated immediately
 * as frames arrive and keeps its identity for the store's lifetime.
 * `revision`, `streamSamples`, `orderedStreams`, and `inactiveStreams` are
 * published together at most once per animation frame (synchronously when
 * `requestAnimationFrame` is unavailable); consumers read `streamHistory` when
 * `revision` changes. `streamSamples` keeps the latest batch for every stream
 * seen during the store's lifetime; `orderedStreams` lists those batches in
 * display order. `inactiveStreams` lists the streams the server announced in
 * discovery results that have not delivered a batch yet.
 */

import { readonly, writable, type Readable } from "svelte/store";

import {
  isDataFrame,
  isDiscoverResult,
  type SampleValue,
  type StreamData,
} from "$lib/protocol";
import {
  classifyStream,
  orderStreamNames,
  type StreamCategory,
  type StreamClassifications,
} from "$lib/stream-classification";
import { websocketStore, type WebSocketStore } from "$lib/stores/websocket";

/** Latest batch of samples for each stream, keyed by stream name. */
export type StreamSamples = Record<string, StreamData>;

/**
 * Seconds of history kept for every numeric stream, and so the span of every
 * chart: streams sampled at different rates share one time scale.
 */
export const WINDOW_SECONDS = 10;

/**
 * Safety cap on rows retained per numeric stream: a full `WINDOW_SECONDS` at
 * up to 2 kHz. Faster streams keep only their newest `MAX_POINTS` rows.
 */
export const MAX_POINTS = 20_000;

/** Maximum marker events retained per marker stream in `streamHistory`. */
export const MAX_MARKERS = 250;

/**
 * Cutoff, in Hz, of the one-pole high-pass applied to EEG for stacked display.
 * It matches the 0.3 s time constant conventional for EEG review and removes
 * electrode offsets and drift, so lanes need no re-centring as data arrives.
 */
export const EEG_HIGH_PASS_HZ = 0.5;

/** Seconds; the time constant of a one-pole filter at `EEG_HIGH_PASS_HZ`. */
const EEG_HIGH_PASS_TIME_CONSTANT = 1 / (2 * Math.PI * EEG_HIGH_PASS_HZ);

/** Memory of the EEG display high-pass, carried from one batch to the next. */
export interface HighPassState {
  /** Last finite input per channel; NaN until a channel's first value. */
  inputs: number[];
  /** Output for each channel's last finite input. */
  outputs: number[];
  /** Time of the last filtered row; spaces rows when no rate is declared. */
  timestamp: number;
}

/**
 * One marker value, kept as received (number or string) with its row time.
 *
 * `channelIndex` is the zero-based originating channel; its label is
 * `history.channel_labels[channelIndex]`. Layout changes reset markers, so
 * retained indices always refer to the current labels.
 */
export interface StreamMarker {
  timestamp: number;
  value: SampleValue;
  channelIndex: number;
}

/**
 * Rolling history for one stream.
 *
 * Numeric (`eeg`/`numeric`) streams keep the rows of their newest
 * `WINDOW_SECONDS`, counted back from their newest timestamp, plus the newest
 * row before that, but never more than `MAX_POINTS` rows. They fill
 * `timestamps` and one aligned `values` column per channel; `markers` stays
 * empty. Marker streams keep up to `MAX_MARKERS` events in `markers`, one per
 * channel per row, with `timestamps` and `values` empty. `latest` is the raw
 * last row of the most recent non-empty batch. `sampleCount` counts rows
 * cumulatively through trimming, resets, and clearing.
 * `layoutGeneration` starts at 1 and advances on every ordered-label change
 * during ingestion, even if intermediate layouts are never published. It is
 * optional for histories supplied by callers; ingested histories always have it.
 * `nominalSrate` is the declared rate (Hz, 0 for irregular) from the latest
 * batch that carried one; charts use it to spread chunk-stamped samples evenly.
 * Ingested EEG histories also keep `highPassed`: each channel after a causal
 * high-pass at `EEG_HIGH_PASS_HZ`, aligned with `values` and trimmed, reset,
 * and cleared with it. Each value is computed once, as its row arrives, so it
 * never changes afterwards; `highPassState` carries the filter between batches.
 */
export interface StreamHistory {
  category: StreamCategory;
  channel_labels: string[];
  layoutGeneration?: number;
  nominalSrate?: number;
  timestamps: number[];
  values: number[][];
  highPassed?: number[][];
  highPassState?: HighPassState;
  latest: SampleValue[];
  markers: StreamMarker[];
  sampleCount: number;
}

/**
 * Rolling history per stream, keyed by stream name. Mutated in place; read it
 * when `revision` changes.
 */
export type StreamHistories = ReadonlyMap<string, StreamHistory>;

/** Live-data stores bound to a WebSocket connection store. */
export interface StreamStores {
  streamSamples: Readable<StreamSamples>;
  streamHistory: StreamHistories;
  revision: Readable<number>;
  orderedStreams: Readable<StreamData[]>;
  inactiveStreams: Readable<string[]>;
  clearHistory: () => void;
  stop: () => void;
}

/**
 * Compares channel layouts to decide whether prior stream state can carry over.
 *
 * @param a - First channel-label list.
 * @param b - Second channel-label list.
 * @returns Whether the channel layouts are unchanged.
 */
function sameLabels(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((label, i) => label === b[i]);
}

/**
 * Defines an own data key, so names like "__proto__" don't touch the prototype.
 *
 * @param record - The destination record.
 * @param key - The stream name to define.
 * @param value - The value stored under the key.
 */
function defineOwn<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Creates numeric columns for non-marker streams; markers need no numeric buffers.
 *
 * @param category - Classification determining whether numeric columns apply.
 * @param labels - Channel labels that determine the numeric column count.
 * @returns Empty numeric columns, or no columns for marker streams.
 */
function emptyValues(category: StreamCategory, labels: string[]): number[][] {
  return category === "marker" ? [] : labels.map(() => []);
}

/**
 * Appends each EEG channel's high-passed value for every row of a batch.
 *
 * Rows are filtered once, in arrival order, so a value never changes after it
 * is computed. Rows are spaced by the declared rate, or by their timestamps when
 * the stream declares none. A channel's first finite value maps to 0; missing
 * values stay NaN and leave that channel's filter memory unchanged.
 *
 * @param history - An EEG history whose `highPassed` columns receive the rows.
 * @param rows - The batch's sample rows.
 * @param timestamps - One timestamp per row.
 */
function appendHighPassed(
  history: StreamHistory,
  rows: SampleValue[][],
  timestamps: number[],
): void {
  const columns = history.highPassed;
  if (!columns) return;
  const state = (history.highPassState ??= {
    inputs: columns.map(() => NaN),
    outputs: columns.map(() => 0),
    timestamp: NaN,
  });
  const rate = history.nominalSrate ?? 0;
  rows.forEach((row, rowIndex) => {
    const timestamp = timestamps[rowIndex];
    const elapsed =
      rate > 0 ? 1 / rate : Math.max(0, timestamp - state.timestamp);
    // NaN only for the first row, when no channel has memory to decay.
    const keep = Math.exp(-elapsed / EEG_HIGH_PASS_TIME_CONSTANT);
    state.timestamp = timestamp;
    row.forEach((value, channel) => {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        columns[channel].push(NaN);
        return;
      }
      const previous = state.inputs[channel];
      const output = Number.isNaN(previous)
        ? 0
        : keep * (state.outputs[channel] + value - previous);
      state.inputs[channel] = value;
      state.outputs[channel] = output;
      columns[channel].push(output);
    });
  });
}

/**
 * Drops numeric rows that fall before the display window, with one splice per
 * column.
 *
 * The window spans `WINDOW_SECONDS` back from the newest timestamp. The newest
 * row before it is kept, so a slow stream's trace still reaches the window's
 * left edge. At most `MAX_POINTS` rows remain.
 *
 * @param history - A numeric history, trimmed in place with its high-passed
 *   columns.
 */
function trimToWindow(history: StreamHistory): void {
  const { timestamps } = history;
  const start = (timestamps.at(-1) ?? 0) - WINDOW_SECONDS;
  let inside = 0;
  while (inside < timestamps.length && timestamps[inside] < start) inside++;
  const drop = Math.max(inside - 1, timestamps.length - MAX_POINTS, 0);
  if (drop === 0) return;
  timestamps.splice(0, drop);
  for (const column of [...history.values, ...(history.highPassed ?? [])]) {
    column.splice(0, drop);
  }
}

/**
 * Adds a batch to a stream's history in place, trimming old rows once.
 *
 * `reset` (a layout, type, or category change) discards retained buffers and
 * `latest`, so a numeric-to-marker switch keeps no numeric rows and stores
 * the whole current batch as events. A numeric batch that starts at or before
 * the newest retained timestamp starts fresh too: its source restarted on an
 * earlier clock, for example after its computer rebooted or when a recording
 * is replayed again, and charts need increasing timestamps. EEG batches also
 * extend `highPassed`.
 *
 * @param history - The stream's history, mutated in place.
 * @param incomingStream - The incoming batch for the stream.
 * @param category - The stream's classification after this batch.
 * @param reset - Whether retained buffers must start fresh.
 */
function appendBatch(
  history: StreamHistory,
  incomingStream: StreamData,
  category: StreamCategory,
  reset: boolean,
): void {
  // Only numeric histories retain row timestamps; marker events never restart.
  const newest = history.timestamps.at(-1);
  const first = incomingStream.timestamps.at(0);
  const restarted =
    newest !== undefined && first !== undefined && first <= newest;
  if (reset || restarted) {
    const labels = incomingStream.channel_labels;
    history.category = category;
    history.channel_labels = [...labels];
    history.timestamps = [];
    history.values = emptyValues(category, labels);
    history.highPassed = category === "eeg" ? labels.map(() => []) : undefined;
    history.highPassState = undefined;
    history.latest = [];
    history.markers = [];
  }
  // Before the samples, so the high-pass spaces them by this batch's rate.
  if (incomingStream.nominal_srate !== undefined) {
    history.nominalSrate = incomingStream.nominal_srate;
  }

  const { samples, timestamps } = incomingStream;
  if (category === "marker") {
    samples.forEach((row, i) => {
      row.forEach((value, channelIndex) => {
        history.markers.push({ timestamp: timestamps[i], value, channelIndex });
      });
    });
    // Counts events, so the oldest retained event may start mid-row.
    const overflow = history.markers.length - MAX_MARKERS;
    if (overflow > 0) {
      history.markers.splice(0, overflow);
    }
  } else {
    samples.forEach((row, i) => {
      history.timestamps.push(timestamps[i]);
      row.forEach((value, channel) => {
        // Numeric streams carry no strings; the type guard only narrows.
        history.values[channel].push(
          typeof value === "number" && Number.isFinite(value) ? value : NaN,
        );
      });
    });
    if (category === "eeg") {
      appendHighPassed(history, samples, timestamps);
    }
    trimToWindow(history);
  }

  history.sampleCount += samples.length;
  if (samples.length > 0) {
    history.latest = [...samples[samples.length - 1]];
  }
}

/**
 * Creates live-data stores bound to a WebSocket connection store.
 *
 * Incoming data updates `streamHistory` and internal state immediately;
 * `revision`, `streamSamples`, `orderedStreams`, and `inactiveStreams` publish
 * together at most once per animation frame, or synchronously without
 * `requestAnimationFrame`. A stream announced by a discovery result is
 * inactive until its first batch arrives; names accumulate across discovery
 * results, including the list the server sends each new connection.
 *
 * @param connection - The connection store to subscribe to.
 * @returns The history map, revision, sample, ordering, and inactive-stream
 *   stores, plus `clearHistory` and a stop function.
 */
export function createStreamStores(
  connection: WebSocketStore = websocketStore,
): StreamStores {
  const streamHistory = new Map<string, StreamHistory>();
  const revision = writable(0);
  const streamSamples = writable<StreamSamples>({});
  const orderedStreams = writable<StreamData[]>([]);
  const inactiveStreams = writable<string[]>([]);
  // Canonical pending state, separate from the published snapshots; it must
  // survive clearHistory so sticky marker streams stay markers.
  const latestSamples = new Map<string, StreamData>();
  const classifications: StreamClassifications = {};
  // Every name announced by a discovery result, active or not.
  const announced = new Set<string>();

  let revisionValue = 0;
  let samplesChanged = false;
  let inactiveChanged = false;
  let publishPending = false;
  let publishing = false;
  let frameId: number | null = null;
  let stopped = false;

  /**
   * Publishes snapshots and bumps `revision`, rebuilding samples if changed.
   *
   * Every snapshot is captured before any subscriber runs, so input delivered
   * by a subscriber mid-publication cannot mix into this publication; it marks
   * state changed again and is published by the next one.
   */
  function publish(): void {
    publishPending = false;
    let snapshot: { samples: StreamSamples; ordered: StreamData[] } | null =
      null;
    if (samplesChanged) {
      samplesChanged = false;
      const samples: StreamSamples = {};
      for (const [name, stream] of latestSamples) {
        defineOwn(samples, name, stream);
      }
      const ordered = orderStreamNames(classifications).map(
        (name) => samples[name],
      );
      snapshot = { samples, ordered };
    }
    let inactive: string[] | null = null;
    if (inactiveChanged) {
      inactiveChanged = false;
      // Default sort compares code units, like the ordering of active streams.
      inactive = [...announced].filter((name) => !latestSamples.has(name));
      inactive.sort();
    }
    revisionValue += 1;
    const nextRevision = revisionValue;
    if (snapshot !== null) {
      streamSamples.set(snapshot.samples);
      orderedStreams.set(snapshot.ordered);
    }
    if (inactive !== null) {
      inactiveStreams.set(inactive);
    }
    revision.set(nextRevision);
  }

  /**
   * Runs the pending publication. Requests made by subscribers while
   * publishing go to the next frame, or run in order right after this one
   * when publishing synchronously, so publications never nest.
   */
  function flush(): void {
    frameId = null;
    if (stopped || publishing) {
      return;
    }
    publishing = true;
    try {
      while (publishPending && !stopped && frameId === null) {
        publish();
      }
    } finally {
      publishing = false;
    }
  }

  /** Requests one publication on the next animation frame. */
  function schedulePublish(): void {
    if (stopped) {
      return;
    }
    publishPending = true;
    if (frameId !== null) {
      return;
    }
    // Looked up per call so environments (and tests) can provide it later.
    const requestFrame = globalThis.requestAnimationFrame;
    if (typeof requestFrame === "function") {
      frameId = requestFrame(flush);
    } else if (!publishing) {
      flush();
    }
  }

  const unsubscribe = connection.onMessage((message) => {
    if (isDiscoverResult(message)) {
      for (const name of message.streams) {
        if (announced.has(name)) continue;
        announced.add(name);
        // An announced stream that already sent data stays active.
        if (!latestSamples.has(name)) inactiveChanged = true;
      }
      if (inactiveChanged) schedulePublish();
    } else if (isDataFrame(message)) {
      for (const stream of message.streams) {
        const name = stream.stream_name;
        if (announced.has(name) && !latestSamples.has(name)) {
          inactiveChanged = true;
        }
        // Own keys only, so names like "constructor" don't resolve to prototypes.
        const previous = Object.prototype.hasOwnProperty.call(
          classifications,
          name,
        )
          ? classifications[name]
          : undefined;
        const current = classifyStream(previous, stream);
        const layoutChanged =
          previous !== undefined &&
          !sameLabels(previous.channelLabels, current.channelLabels);
        const reset =
          previous === undefined ||
          layoutChanged ||
          previous.category !== current.category ||
          previous.streamType !== current.streamType;
        defineOwn(classifications, name, current);
        latestSamples.set(name, stream);
        let history = streamHistory.get(name);
        if (history === undefined) {
          history = {
            category: current.category,
            channel_labels: [],
            layoutGeneration: 1,
            timestamps: [],
            values: [],
            latest: [],
            markers: [],
            sampleCount: 0,
          };
          streamHistory.set(name, history);
        } else if (layoutChanged) {
          history.layoutGeneration = (history.layoutGeneration ?? 0) + 1;
        }
        appendBatch(history, stream, current.category, reset);
      }
      samplesChanged = true;
      schedulePublish();
    }
  });

  /**
   * Clears retained timestamps, values (high-passed EEG columns included), and
   * markers immediately while preserving stream membership, latest samples,
   * sample counts, EEG filter memory, classifications, and inactive streams;
   * notifies through the frame queue.
   */
  function clearHistory(): void {
    for (const history of streamHistory.values()) {
      history.timestamps.length = 0;
      for (const column of [...history.values, ...(history.highPassed ?? [])]) {
        column.length = 0;
      }
      history.markers.length = 0;
    }
    schedulePublish();
  }

  /**
   * Cancels any pending publication and unsubscribes; accepted history stays.
   */
  function stop(): void {
    stopped = true;
    publishPending = false;
    if (frameId !== null) {
      globalThis.cancelAnimationFrame?.(frameId);
      frameId = null;
    }
    unsubscribe();
  }

  return {
    streamSamples: readonly(streamSamples),
    streamHistory,
    revision: readonly(revision),
    orderedStreams: readonly(orderedStreams),
    inactiveStreams: readonly(inactiveStreams),
    clearHistory,
    stop,
  };
}

const stores = createStreamStores();

/** Latest batch per stream seen since load, keyed by stream name. */
export const streamSamples = stores.streamSamples;

/** Bounded rolling history per stream, keyed by stream name; non-reactive. */
export const streamHistory = stores.streamHistory;

/** Increments once per publication; read `streamHistory` when it changes. */
export const revision = stores.revision;

/** Latest batches ordered for display, shared by every stream list. */
export const orderedStreams = stores.orderedStreams;

/**
 * Clears retained history while preserving latest samples and counts.
 *
 * @see StreamStores.clearHistory
 */
export const clearHistory = stores.clearHistory;

/** Announced streams that have not sent data yet, in code-unit order. */
export const inactiveStreams = stores.inactiveStreams;

/** Removes the application-wide store's WebSocket message subscription. */
export const stopStreamStores = stores.stop;
