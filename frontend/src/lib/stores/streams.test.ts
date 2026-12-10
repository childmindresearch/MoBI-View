/** Unit tests for the live stream-data stores. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { get } from "svelte/store";
import { writable } from "svelte/store";

import { parseServerMessage, type StreamData } from "$lib/protocol";
import { classifyStream } from "$lib/stream-classification";
import { createChannelVisibilityStore } from "$lib/stores/channel-visibility";
import {
  createWebSocketStore,
  type ConnectionStatus,
  type MessageHandler,
  type WebSocketStore,
} from "$lib/stores/websocket";
import {
  EEG_HIGH_PASS_HZ,
  MAX_MARKERS,
  MAX_POINTS,
  WINDOW_SECONDS,
  createStreamStores,
  type StreamHistories,
  type StreamHistory,
} from "$lib/stores/streams";

/**
 * Reads one stream's history, failing the test when it is missing.
 *
 * @param histories - The history map to read.
 * @param name - The stream name.
 * @returns The stream's history.
 */
function historyOf(histories: StreamHistories, name: string): StreamHistory {
  const history = histories.get(name);
  if (history === undefined) {
    throw new Error(`no history for ${name}`);
  }
  return history;
}

/**
 * Minimal connection-store double that lets a test emit server messages.
 *
 * @returns A WebSocket store double with an `emit` helper for test messages.
 */
function createFakeConnection(): WebSocketStore & {
  emit: (raw: string) => void;
} {
  let handler: MessageHandler | null = null;
  return {
    subscribe: writable<ConnectionStatus>("idle").subscribe,
    connect: () => {},
    disconnect: () => {},
    reconnect: () => {},
    sendDiscover: () => true,
    discovering: writable(false),
    onMessage: (nextHandler: MessageHandler) => {
      handler = nextHandler;
      return () => {
        handler = null;
      };
    },
    emit: (raw) => {
      const message = parseServerMessage(raw);
      if (message !== null) {
        handler?.(message);
      }
    },
  };
}

describe("streamSamples", () => {
  it("starts empty", () => {
    const connection = createFakeConnection();
    const { streamSamples } = createStreamStores(connection);

    expect(get(streamSamples)).toEqual({});
  });

  it("records the latest batch for each stream in a data frame", () => {
    const connection = createFakeConnection();
    const { streamSamples } = createStreamStores(connection);
    const eegStream = {
      stream_name: "EEG",
      samples: [
        [1, 2],
        [3, 4],
      ],
      timestamps: [10, 10.004],
      channel_labels: ["a", "b"],
    };
    const gazeStream = {
      stream_name: "Gaze",
      samples: [[3]],
      timestamps: [10],
      channel_labels: ["x"],
    };

    connection.emit(
      JSON.stringify({
        streams: [eegStream, gazeStream],
      }),
    );

    expect(get(streamSamples)).toEqual({
      EEG: eegStream,
      Gaze: gazeStream,
    });
  });

  it("overwrites a stream with its most recent batch", () => {
    const connection = createFakeConnection();
    const { streamSamples } = createStreamStores(connection);
    const firstBatch = {
      stream_name: "EEG",
      samples: [[1]],
      timestamps: [10],
      channel_labels: ["a"],
    };
    const nextBatch = {
      ...firstBatch,
      samples: [[8], [9]],
      timestamps: [10.004, 10.008],
    };

    connection.emit(JSON.stringify({ streams: [firstBatch] }));
    connection.emit(JSON.stringify({ streams: [nextBatch] }));

    expect(get(streamSamples)).toEqual({ EEG: nextBatch });
  });

  it("stops receiving data after stop is called", () => {
    const connection = createFakeConnection();
    const { streamSamples, stop } = createStreamStores(connection);
    const firstBatch = {
      stream_name: "EEG",
      samples: [[1]],
      timestamps: [10],
      channel_labels: ["a"],
    };
    const nextBatch = {
      ...firstBatch,
      samples: [[9]],
      timestamps: [10.004],
    };

    connection.emit(JSON.stringify({ streams: [firstBatch] }));
    stop();
    connection.emit(JSON.stringify({ streams: [nextBatch] }));

    expect(get(streamSamples)).toEqual({ EEG: firstBatch });
  });
});

/**
 * Serializes a discovery result naming the given streams.
 *
 * @param streams - Names the server announces.
 * @returns The JSON message text.
 */
function discovered(...streams: string[]): string {
  return JSON.stringify({ type: "discover_result", streams });
}

describe("inactiveStreams", () => {
  it("starts empty", () => {
    const connection = createFakeConnection();
    const { inactiveStreams } = createStreamStores(connection);

    expect(get(inactiveStreams)).toEqual([]);
  });

  it("lists announced streams without data in code-unit order", () => {
    const connection = createFakeConnection();
    const { inactiveStreams } = createStreamStores(connection);

    connection.emit(discovered("Gaze", "EEG", "eye", "Z"));

    expect(get(inactiveStreams)).toEqual(["EEG", "Gaze", "Z", "eye"]);
  });

  it("moves a stream to the active ones with its first batch", () => {
    const connection = createFakeConnection();
    const { inactiveStreams, orderedStreams } = createStreamStores(connection);
    connection.emit(discovered("EEG", "Gaze"));

    connection.emit(JSON.stringify({ streams: [rows(0, 1)] }));

    expect(get(inactiveStreams)).toEqual(["Gaze"]);
    expect(get(orderedStreams).map((stream) => stream.stream_name)).toEqual([
      "EEG",
    ]);
  });

  it("never lists a stream that already sent data", () => {
    const connection = createFakeConnection();
    const { inactiveStreams } = createStreamStores(connection);
    connection.emit(JSON.stringify({ streams: [rows(0, 1)] }));

    connection.emit(discovered("EEG", "Gaze"));

    expect(get(inactiveStreams)).toEqual(["Gaze"]);
  });

  it("accumulates names across results, such as each connection's list", () => {
    const connection = createFakeConnection();
    const { inactiveStreams } = createStreamStores(connection);

    connection.emit(discovered("B"));
    connection.emit(discovered("A", "B"));
    connection.emit(discovered());

    expect(get(inactiveStreams)).toEqual(["A", "B"]);
  });

  it("does not populate samples, history, or ordering", () => {
    const connection = createFakeConnection();
    const { streamSamples, streamHistory, orderedStreams } =
      createStreamStores(connection);

    connection.emit(discovered("EEG"));

    expect(get(streamSamples)).toEqual({});
    expect(streamHistory.size).toBe(0);
    expect(get(orderedStreams)).toEqual([]);
  });
});

/**
 * Builds a one-channel batch whose values and timestamps equal row numbers.
 *
 * @param start - First row value and timestamp.
 * @param count - Number of rows to generate.
 * @param name - Stream name, defaulting to `EEG`.
 * @returns A one-channel batch with consecutive values and timestamps.
 */
function rows(start: number, count: number, name = "EEG") {
  const ids = Array.from({ length: count }, (_, i) => start + i);
  return {
    stream_name: name,
    samples: ids.map((id) => [id]),
    timestamps: ids,
    channel_labels: ["a"],
  };
}

describe("streamHistory", () => {
  it("starts empty", () => {
    const { streamHistory } = createStreamStores(createFakeConnection());

    expect(streamHistory.size).toBe(0);
  });

  it("appends batches in order as aligned columns", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);
    const base = { stream_name: "EEG", channel_labels: ["a", "b"] };

    connection.emit(
      JSON.stringify({
        streams: [{ ...base, samples: [[1, 2]], timestamps: [10] }],
      }),
    );
    connection.emit(
      JSON.stringify({
        streams: [
          {
            ...base,
            samples: [
              [3, 4],
              [5, 6],
            ],
            timestamps: [11, 12],
          },
        ],
      }),
    );

    expect(historyOf(streamHistory, "EEG")).toEqual({
      category: "numeric",
      channel_labels: ["a", "b"],
      layoutGeneration: 1,
      timestamps: [10, 11, 12],
      values: [
        [1, 3, 5],
        [2, 4, 6],
      ],
      latest: [5, 6],
      markers: [],
      sampleCount: 3,
    });
  });

  it("accumulates repeated stream names within a frame", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [rows(0, 2), rows(2, 1)] }));
    let history = historyOf(streamHistory, "EEG");
    expect(history.timestamps).toEqual([0, 1, 2]);
    expect(history.sampleCount).toBe(3);

    connection.emit(JSON.stringify({ streams: [rows(3, 1), rows(4, 2)] }));
    history = historyOf(streamHistory, "EEG");
    expect(history.values).toEqual([[0, 1, 2, 3, 4, 5]]);
    expect(history.latest).toEqual([5]);
    expect(history.sampleCount).toBe(6);
  });

  it("handles stream names matching Object prototype properties", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(
      JSON.stringify({ streams: [rows(0, 1, "constructor"), rows(5, 1)] }),
    );

    const history = streamHistory;
    expect(historyOf(history, "constructor")).toMatchObject({
      timestamps: [0],
      sampleCount: 1,
    });
    expect(historyOf(history, "EEG").timestamps).toEqual([5]);
  });

  it("accumulates a stream named __proto__ across frames", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [rows(1, 1, "__proto__")] }));
    connection.emit(JSON.stringify({ streams: [rows(2, 1, "__proto__")] }));
    connection.emit(JSON.stringify({ streams: [rows(0, 1)] }));

    const history = streamHistory;
    expect([...history.keys()]).toEqual(["__proto__", "EEG"]);
    const proto = historyOf(history, "__proto__");
    expect(proto).toMatchObject({ timestamps: [1, 2], sampleCount: 2 });
  });

  it("keeps streams independent", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [rows(0, 2), rows(5, 1, "G")] }));
    connection.emit(JSON.stringify({ streams: [rows(2, 1)] }));

    const history = streamHistory;
    expect(historyOf(history, "EEG").values).toEqual([[0, 1, 2]]);
    expect(historyOf(history, "G").values).toEqual([[5]]);
    expect(historyOf(history, "G").sampleCount).toBe(1);
  });

  it("keeps the newest WINDOW_SECONDS of rows and the row before them", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);
    expect(WINDOW_SECONDS).toBe(10);

    // rows() stamps one row per second. Rows 1-11 fill the window ending at
    // 11; row 0 is kept so the trace reaches the window's left edge.
    connection.emit(JSON.stringify({ streams: [rows(0, 12)] }));
    let history = historyOf(streamHistory, "EEG");
    expect(history.timestamps).toEqual(Array.from({ length: 12 }, (_, i) => i));

    connection.emit(JSON.stringify({ streams: [rows(12, 1)] }));
    history = historyOf(streamHistory, "EEG");
    expect(history.timestamps).toHaveLength(12);
    expect(history.timestamps[0]).toBe(1);

    // After a pause, only the newest row before the window survives.
    connection.emit(JSON.stringify({ streams: [rows(100, 2)] }));
    history = historyOf(streamHistory, "EEG");
    expect(history.timestamps).toEqual([12, 100, 101]);
    expect(history.values[0]).toEqual([12, 100, 101]);
    expect(history.sampleCount).toBe(15);
  });

  it("caps a stream fast enough to fill the window at MAX_POINTS rows", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);
    // At 10 kHz, MAX_POINTS rows span 2 s, well inside the window.
    const fast = (start: number, count: number) => ({
      ...rows(start, count),
      timestamps: Array.from({ length: count }, (_, i) => (start + i) / 10_000),
    });

    connection.emit(JSON.stringify({ streams: [fast(0, MAX_POINTS - 10)] }));
    connection.emit(JSON.stringify({ streams: [fast(MAX_POINTS - 10, 60)] }));
    let history = historyOf(streamHistory, "EEG");
    expect(history.timestamps).toHaveLength(MAX_POINTS);
    expect(history.values[0][0]).toBe(50);
    expect(history.values[0].at(-1)).toBe(MAX_POINTS + 49);

    // An oversized batch keeps only its own newest rows.
    connection.emit(
      JSON.stringify({ streams: [fast(MAX_POINTS + 50, MAX_POINTS + 100)] }),
    );
    history = historyOf(streamHistory, "EEG");
    expect(history.timestamps).toHaveLength(MAX_POINTS);
    expect(history.values[0][0]).toBe(MAX_POINTS + 150);
    expect(history.values[0].at(-1)).toBe(2 * MAX_POINTS + 149);
    expect(history.sampleCount).toBe(2 * MAX_POINTS + 150);
  });

  it("trims each array at most once per batch", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);
    connection.emit(JSON.stringify({ streams: [rows(0, 12)] }));
    const splice = vi.spyOn(Array.prototype, "splice");

    connection.emit(JSON.stringify({ streams: [rows(12, 5)] }));
    const calls = splice.mock.calls.length;
    splice.mockRestore();

    // timestamps and one column.
    expect(calls).toBe(2);
    expect(historyOf(streamHistory, "EEG").timestamps[0]).toBe(5);
  });

  it("stores non-finite numbers as NaN without mutating inputs", () => {
    const connection = createFakeConnection();
    const { streamSamples, streamHistory } = createStreamStores(connection);

    connection.emit(
      '{"streams":[{"stream_name":"EEG","samples":[[1e999,1],[-1e999,2]],' +
        '"timestamps":[1,2],"channel_labels":["a","b"]}]}',
    );

    const history = historyOf(streamHistory, "EEG");
    expect(history.values).toEqual([
      [NaN, NaN],
      [1, 2],
    ]);
    expect(history.markers).toEqual([]);
    expect(history.latest).toEqual([-Infinity, 2]);
    expect(get(streamSamples).EEG.samples).toEqual([
      [Infinity, 1],
      [-Infinity, 2],
    ]);
  });

  it("records the declared rate of the latest batch that carries one", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);
    const emit = (rate?: number) =>
      connection.emit(
        JSON.stringify({
          streams: [
            {
              stream_name: "EEG",
              samples: [[1]],
              timestamps: [streamHistory.get("EEG")?.timestamps.length ?? 0],
              channel_labels: ["Fz"],
              ...(rate === undefined ? {} : { nominal_srate: rate }),
            },
          ],
        }),
      );

    emit();
    expect(historyOf(streamHistory, "EEG").nominalSrate).toBeUndefined();
    emit(300);
    expect(historyOf(streamHistory, "EEG").nominalSrate).toBe(300);
    emit();
    expect(historyOf(streamHistory, "EEG").nominalSrate).toBe(300);
    emit(0);
    expect(historyOf(streamHistory, "EEG").nominalSrate).toBe(0);
  });

  it("appends timestamps for zero-channel rows", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(
      JSON.stringify({
        streams: [
          {
            stream_name: "Z",
            samples: [[], []],
            timestamps: [1, 2],
            channel_labels: [],
          },
        ],
      }),
    );

    const history = historyOf(streamHistory, "Z");
    expect(history.timestamps).toEqual([1, 2]);
    expect(history.values).toEqual([]);
    expect(history.latest).toEqual([]);
    expect(history.sampleCount).toBe(2);
  });

  it("resets retained rows when the channel layout changes", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [rows(0, 3)] }));
    connection.emit(
      JSON.stringify({
        streams: [{ ...rows(3, 1), channel_labels: ["renamed"] }],
      }),
    );
    let history = historyOf(streamHistory, "EEG");
    expect(history.channel_labels).toEqual(["renamed"]);
    expect(history.timestamps).toEqual([3]);
    expect(history.sampleCount).toBe(4);

    connection.emit(
      JSON.stringify({
        streams: [
          {
            stream_name: "EEG",
            samples: [],
            timestamps: [],
            channel_labels: ["a", "b"],
          },
        ],
      }),
    );
    history = historyOf(streamHistory, "EEG");
    expect(history.values).toEqual([[], []]);
    expect(history.latest).toEqual([]);
    expect(history.sampleCount).toBe(4);
  });

  it("starts a numeric stream afresh when its timestamps restart earlier", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [rows(100, 3)] }));
    connection.emit(JSON.stringify({ streams: [rows(50, 2)] }));
    let history = historyOf(streamHistory, "EEG");
    expect(history.timestamps).toEqual([50, 51]);
    expect(history.values).toEqual([[50, 51]]);
    expect(history.latest).toEqual([51]);
    expect(history.sampleCount).toBe(5);
    expect(history.layoutGeneration).toBe(1);

    // A batch starting on the newest timestamp cannot extend the timeline.
    connection.emit(JSON.stringify({ streams: [rows(51, 2)] }));
    history = historyOf(streamHistory, "EEG");
    expect(history.timestamps).toEqual([51, 52]);

    connection.emit(JSON.stringify({ streams: [rows(53, 1)] }));
    expect(historyOf(streamHistory, "EEG").timestamps).toEqual([51, 52, 53]);
  });

  it("keeps latest and history for an empty batch", () => {
    const connection = createFakeConnection();
    const { streamHistory, streamSamples } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [rows(0, 2)] }));
    connection.emit(JSON.stringify({ streams: [rows(2, 0)] }));

    const history = historyOf(streamHistory, "EEG");
    expect(history.latest).toEqual([1]);
    expect(history.timestamps).toEqual([0, 1]);
    expect(history.sampleCount).toBe(2);
    expect(get(streamSamples).EEG.samples).toEqual([]);
  });

  it("keeps map and history identity, bumping revision per frame", () => {
    const connection = createFakeConnection();
    const { streamHistory, revision } = createStreamStores(connection);
    const seen: number[] = [];
    const unsubscribe = revision.subscribe((value) => {
      seen.push(value);
    });

    connection.emit(JSON.stringify({ streams: [rows(0, 1)] }));
    const first = historyOf(streamHistory, "EEG");
    connection.emit(JSON.stringify({ streams: [rows(1, 1)] }));
    unsubscribe();

    expect(seen).toEqual([0, 1, 2]);
    expect(historyOf(streamHistory, "EEG")).toBe(first);
    expect(first.timestamps).toEqual([0, 1]);
  });

  it("is not populated by discovery", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(discovered("EEG"));

    expect(streamHistory.size).toBe(0);
  });

  it("stops updating history and latest batches after stop", () => {
    const connection = createFakeConnection();
    const { streamHistory, streamSamples, stop } =
      createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [rows(0, 1)] }));
    stop();
    connection.emit(JSON.stringify({ streams: [rows(1, 1)] }));

    expect(historyOf(streamHistory, "EEG").timestamps).toEqual([0]);
    expect(get(streamSamples).EEG.samples).toEqual([[0]]);
  });
});

/**
 * Builds a marker batch with one channel per entry in the first row.
 *
 * @param values - Sample rows containing marker values.
 * @param start - First row timestamp, defaulting to zero.
 * @param name - Stream name, defaulting to `M`.
 * @param streamType - Declared stream type, defaulting to `Markers`.
 * @returns A marker batch with timestamps based on row indices.
 */
function markerBatch(
  values: (number | string)[][],
  start = 0,
  name = "M",
  streamType: string | undefined = "Markers",
) {
  return {
    stream_name: name,
    samples: values,
    timestamps: values.map((_, i) => start + i),
    channel_labels: (values[0] ?? ["m"]).map((_, i) => `m${i}`),
    ...(streamType === undefined ? {} : { stream_type: streamType }),
  };
}

/**
 * Builds a one-channel marker batch of `count` string events.
 *
 * @param start - First event number and timestamp.
 * @param count - Number of events to generate.
 * @param name - Stream name, defaulting to `M`.
 * @returns A marker batch containing consecutive string events.
 */
function markerRows(start: number, count: number, name = "M") {
  return markerBatch(
    Array.from({ length: count }, (_, i) => [`e${start + i}`]),
    start,
    name,
  );
}

describe("streamHistory markers", () => {
  it("stores one event per channel, row then channel order", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(
      JSON.stringify({
        streams: [
          markerBatch(
            [
              ["start", 1],
              [2, "y"],
            ],
            5,
            "M",
          ),
        ],
      }),
    );

    const history = historyOf(streamHistory, "M");
    expect(history).toEqual({
      category: "marker",
      channel_labels: ["m0", "m1"],
      layoutGeneration: 1,
      timestamps: [],
      values: [],
      latest: [2, "y"],
      markers: [
        { timestamp: 5, value: "start", channelIndex: 0 },
        { timestamp: 5, value: 1, channelIndex: 1 },
        { timestamp: 6, value: 2, channelIndex: 0 },
        { timestamp: 6, value: "y", channelIndex: 1 },
      ],
      sampleCount: 2,
    });
  });

  it("keeps numeric values on a Markers-typed stream as numbers", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [markerBatch([[7], [8]])] }));

    expect(historyOf(streamHistory, "M").markers).toEqual([
      { timestamp: 0, value: 7, channelIndex: 0 },
      { timestamp: 1, value: 8, channelIndex: 0 },
    ]);
  });

  it("caps events, not rows, at MAX_MARKERS", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);
    const half = MAX_MARKERS / 2;
    const twoChannel = Array.from({ length: half }, (_, i) => [i, `s${i}`]);

    connection.emit(JSON.stringify({ streams: [markerBatch(twoChannel)] }));
    let history = historyOf(streamHistory, "M");
    expect(MAX_MARKERS).toBe(250);
    expect(history.markers).toHaveLength(MAX_MARKERS);
    expect(history.markers[0]).toEqual({
      timestamp: 0,
      value: 0,
      channelIndex: 0,
    });

    connection.emit(
      JSON.stringify({ streams: [markerBatch([["a", "b"]], half)] }),
    );
    history = historyOf(streamHistory, "M");
    expect(history.markers).toHaveLength(MAX_MARKERS);
    expect(history.markers[0]).toEqual({
      timestamp: 1,
      value: 1,
      channelIndex: 0,
    });
    expect(history.markers.at(-1)).toEqual({
      timestamp: half,
      value: "b",
      channelIndex: 1,
    });
    expect(history.sampleCount).toBe(half + 1);
  });

  it("keeps only the newest events from an oversized batch, trimming once", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);
    connection.emit(JSON.stringify({ streams: [markerRows(0, 10)] }));
    const splice = vi.spyOn(Array.prototype, "splice");

    connection.emit(JSON.stringify({ streams: [markerRows(10, 400)] }));
    const calls = splice.mock.calls.length;
    splice.mockRestore();

    const history = historyOf(streamHistory, "M");
    expect(calls).toBe(1);
    expect(history.markers).toHaveLength(MAX_MARKERS);
    expect(history.markers[0]).toEqual({
      timestamp: 160,
      value: "e160",
      channelIndex: 0,
    });
    expect(history.markers.at(-1)).toEqual({
      timestamp: 409,
      value: "e409",
      channelIndex: 0,
    });
    expect(history.sampleCount).toBe(410);
  });

  it("does not mutate the incoming batch", () => {
    const connection = createFakeConnection();
    const { streamSamples, streamHistory } = createStreamStores(connection);
    const batch = markerBatch([["a", 1]]);

    connection.emit(JSON.stringify({ streams: [batch] }));
    historyOf(streamHistory, "M").latest.push("extra");

    expect(get(streamSamples).M).toEqual(batch);
  });

  it("keeps marker and numeric streams independent, with repeated names", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(
      JSON.stringify({
        streams: [markerRows(0, 1), rows(0, 1), markerRows(1, 2)],
      }),
    );

    const history = streamHistory;
    expect(
      historyOf(history, "M").markers.map((marker) => marker.value),
    ).toEqual(["e0", "e1", "e2"]);
    expect(historyOf(history, "M").sampleCount).toBe(3);
    expect(historyOf(history, "EEG").values).toEqual([[0]]);
    expect(historyOf(history, "EEG").markers).toEqual([]);
  });

  it("handles marker streams named like prototype properties", () => {
    const connection = createFakeConnection();
    const { streamHistory, orderedStreams } = createStreamStores(connection);

    connection.emit(
      JSON.stringify({
        streams: [markerRows(0, 1, "__proto__"), markerRows(0, 1, "toString")],
      }),
    );
    connection.emit(
      JSON.stringify({ streams: [markerRows(1, 1, "__proto__")] }),
    );

    const history = streamHistory;
    expect([...history.keys()]).toEqual(["__proto__", "toString"]);
    const proto = historyOf(history, "__proto__");
    expect(proto.markers).toHaveLength(2);
    expect(historyOf(history, "toString").markers).toHaveLength(1);
    expect(get(orderedStreams).map((stream) => stream.stream_name)).toEqual([
      "__proto__",
      "toString",
    ]);
  });

  it("keeps the newest 250 of 252 events, starting mid-row", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);
    const batch = threeChannelMarkers(0, 84);

    connection.emit(JSON.stringify({ streams: [batch] }));

    const history = historyOf(streamHistory, "M");
    expect(history.markers).toHaveLength(MAX_MARKERS);
    const first = history.markers[0];
    expect(first).toEqual({ timestamp: 0, value: "r0c2", channelIndex: 2 });
    expect(history.channel_labels[first.channelIndex]).toBe("m2");
    expect(history.markers[1]).toEqual({
      timestamp: 1,
      value: "r1c0",
      channelIndex: 0,
    });
    expect(history.markers.at(-1)).toEqual({
      timestamp: 83,
      value: "r83c2",
      channelIndex: 2,
    });
    expect(history.sampleCount).toBe(84);
    expect(history.latest).toEqual(["r83c0", "r83c1", "r83c2"]);
  });

  it("caps events across batches with correct channel indices", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [threeChannelMarkers(0, 80)] }));
    connection.emit(JSON.stringify({ streams: [threeChannelMarkers(80, 4)] }));

    const history = historyOf(streamHistory, "M");
    expect(history.markers).toHaveLength(MAX_MARKERS);
    expect(history.markers[0]).toEqual({
      timestamp: 0,
      value: "r0c2",
      channelIndex: 2,
    });
    expect(history.markers.at(-1)).toEqual({
      timestamp: 83,
      value: "r83c2",
      channelIndex: 2,
    });
    expect(history.sampleCount).toBe(84);
  });

  it("discards old markers when the label layout changes", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);
    connection.emit(JSON.stringify({ streams: [threeChannelMarkers(0, 2)] }));

    connection.emit(JSON.stringify({ streams: [markerBatch([["solo"]], 2)] }));

    const history = historyOf(streamHistory, "M");
    expect(history.channel_labels).toEqual(["m0"]);
    expect(history.markers).toEqual([
      { timestamp: 2, value: "solo", channelIndex: 0 },
    ]);
    expect(history.sampleCount).toBe(3);
  });
});

/**
 * Builds a three-channel marker batch whose values name their row and channel.
 *
 * @param start - First row number and timestamp.
 * @param count - Number of rows to generate.
 * @returns A marker batch with values like `r0c2` and labels `m0`–`m2`.
 */
function threeChannelMarkers(start: number, count: number) {
  return markerBatch(
    Array.from({ length: count }, (_, i) =>
      [0, 1, 2].map((channel) => `r${start + i}c${channel}`),
    ),
    start,
  );
}

describe("streamHistory category transitions", () => {
  it("drops numeric rows and stores the whole switching batch as events", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [rows(0, 3)] }));
    connection.emit(
      JSON.stringify({
        streams: [
          {
            ...rows(3, 2),
            samples: [[3], ["go"]],
          },
        ],
      }),
    );

    let history = historyOf(streamHistory, "EEG");
    expect(history.category).toBe("marker");
    expect(history.timestamps).toEqual([]);
    expect(history.values).toEqual([]);
    expect(history.markers).toEqual([
      { timestamp: 3, value: 3, channelIndex: 0 },
      { timestamp: 4, value: "go", channelIndex: 0 },
    ]);
    expect(history.latest).toEqual(["go"]);
    expect(history.sampleCount).toBe(5);

    // Sticky: an all-numeric batch with the same layout stays a marker.
    connection.emit(JSON.stringify({ streams: [rows(5, 1)] }));
    history = historyOf(streamHistory, "EEG");
    expect(history.category).toBe("marker");
    expect(history.markers).toHaveLength(3);

    // A type change resets to numeric, keeping the cumulative count.
    connection.emit(
      JSON.stringify({ streams: [{ ...rows(6, 2), stream_type: "EEG" }] }),
    );
    history = historyOf(streamHistory, "EEG");
    expect(history.category).toBe("eeg");
    expect(history.markers).toEqual([]);
    expect(history.timestamps).toEqual([6, 7]);
    expect(history.values).toEqual([[6, 7]]);
    expect(history.latest).toEqual([7]);
    expect(history.sampleCount).toBe(8);
  });

  it("resets latest on a type change with an empty batch", () => {
    const connection = createFakeConnection();
    const { streamHistory } = createStreamStores(connection);

    connection.emit(JSON.stringify({ streams: [rows(0, 2)] }));
    connection.emit(
      JSON.stringify({ streams: [{ ...rows(2, 0), stream_type: "Markers" }] }),
    );

    const history = historyOf(streamHistory, "EEG");
    expect(history.category).toBe("marker");
    expect(history.latest).toEqual([]);
    expect(history.timestamps).toEqual([]);
    expect(history.sampleCount).toBe(2);
  });

  it("preserves layout generation and visibility through type and category changes", () => {
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const visibility = createChannelVisibilityStore();
    connection.emit(frame(rows(0, 1)));
    const history = historyOf(stores.streamHistory, "EEG");
    const generation = history.layoutGeneration;
    expect(generation).toBeTypeOf("number");
    visibility.syncLayout("EEG", history.channel_labels, generation);
    visibility.toggle("EEG", 0);

    for (const batch of [
      { ...rows(1, 1), samples: [["go"]] },
      { ...rows(2, 1), stream_type: "EEG" },
      { ...rows(3, 0), stream_type: "Markers" },
    ]) {
      connection.emit(frame(batch));
      expect(history.layoutGeneration).toBe(generation);
      visibility.syncLayout(
        "EEG",
        history.channel_labels,
        history.layoutGeneration,
      );
      expect(get(visibility).EEG?.visibleIndices).toEqual([]);
    }
    stores.stop();
  });
});

describe("streamHistory EEG high-pass", () => {
  const TIME_CONSTANT = 1 / (2 * Math.PI * EEG_HIGH_PASS_HZ);

  /**
   * Feeds EEG-typed batches through a fake connection.
   *
   * @param rate - Declared rate; rows are stamped at that rate by default.
   * @returns The stores and an `emit` that returns the EEG history.
   */
  function eegFeed(rate: number) {
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    let row = 0;
    const emit = (
      samples: (number | string | null)[][],
      {
        timestamps = samples.map(() => row++ / (rate || 1)),
        labels = ["Fz", "Cz"],
      }: { timestamps?: number[]; labels?: string[] } = {},
    ) => {
      connection.emit(
        JSON.stringify({
          streams: [
            {
              stream_name: "EEG",
              stream_type: "EEG",
              channel_labels: labels,
              samples,
              timestamps,
              nominal_srate: rate,
            },
          ],
        }),
      );
      return historyOf(stores.streamHistory, "EEG");
    };
    return { stores, emit };
  }

  it("removes offsets from the first value and never revises a value", () => {
    const { emit } = eegFeed(100);
    const keep = Math.exp(-0.01 / TIME_CONSTANT);
    let h = emit([
      [1000, -50],
      [1000, -50],
      [1010, -50],
    ]);
    expect(h.highPassed).toEqual([
      [0, 0, keep * 10],
      [0, 0, 0],
    ]);
    const drawn = h.highPassed!.map((column) => [...column]);

    h = emit([
      [1010, -50],
      [1010, -50],
    ]);
    expect(h.highPassed!.map((column) => column.slice(0, 3))).toEqual(drawn);
    // After a step the output decays by the same factor every row.
    expect(h.highPassed![0][3]).toBeCloseTo(10 * keep ** 2, 12);
    expect(h.highPassed![0][4]).toBeCloseTo(10 * keep ** 3, 12);
    expect(h.values[0]).toEqual([1000, 1000, 1010, 1010, 1010]);
  });

  it("keeps missing values NaN without disturbing the filter", () => {
    const { emit } = eegFeed(100);
    const keep = Math.exp(-0.01 / TIME_CONSTANT);
    const h = emit([
      [5, 1],
      [null, 1],
      [15, 1],
    ]);
    expect(h.highPassed).toEqual([
      [0, NaN, keep * 10],
      [0, 0, 0],
    ]);
  });

  it("restarts the filter with the rows when timestamps restart earlier", () => {
    const { emit } = eegFeed(100);
    const keep = Math.exp(-0.01 / TIME_CONSTANT);
    emit(
      [
        [5, 1],
        [15, 1],
      ],
      { timestamps: [100, 100.01] },
    );
    const h = emit(
      [
        [1000, -50],
        [1010, -50],
      ],
      { timestamps: [50, 50.01] },
    );
    expect(h.timestamps).toEqual([50, 50.01]);
    expect(h.highPassed).toEqual([
      [0, keep * 10],
      [0, 0],
    ]);
  });

  it("spaces rows by their timestamps when a stream declares no rate", () => {
    const { emit } = eegFeed(0);
    const h = emit(
      [
        [0, 0],
        [10, 0],
      ],
      { timestamps: [100, 100.5] },
    );
    expect(h.highPassed![0][1]).toBeCloseTo(
      10 * Math.exp(-0.5 / TIME_CONSTANT),
      12,
    );
  });

  it("trims, clears, and resets high-passed columns with the raw values", () => {
    // Steps of 1/128 s are exact in binary, so row 5 lands on the window edge.
    const { stores, emit } = eegFeed(128);
    const keep = Math.exp(-1 / 128 / TIME_CONSTANT);
    const count = 128 * WINDOW_SECONDS + 6;
    let h = emit(Array.from({ length: count }, (_, i) => [i, 0]));
    // Row 4 stays as the newest row before the window.
    expect(h.values[0][0]).toBe(4);
    expect(h.highPassed!.map((column) => column.length)).toEqual([
      count - 4,
      count - 4,
    ]);

    // Clearing keeps the filter memory, so a ramp continues where it was.
    stores.clearHistory();
    expect(h.highPassed).toEqual([[], []]);
    h = emit([[count, 0]]);
    expect(h.highPassed![0][0]).toBeCloseTo(keep / (1 - keep), 6);

    h = emit([[3]], { labels: ["Pz"] });
    expect(h.highPassed).toEqual([[0]]);
    h = emit([["blink"]], { labels: ["Pz"] });
    expect(h.category).toBe("marker");
    expect(h.highPassed).toBeUndefined();
  });
});

describe("clearHistory", () => {
  it("empties buffers but keeps latest, counts, category, and other stores", () => {
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const disconnect = vi.spyOn(connection, "disconnect");
    connection.emit(discovered("EEG", "M", "Quiet"));
    connection.emit(
      JSON.stringify({ streams: [rows(0, 2), markerBatch([["x", 1]])] }),
    );
    const samples = get(stores.streamSamples);
    const ordered = get(stores.orderedStreams);
    const inactive = get(stores.inactiveStreams);
    const seen: number[] = [];
    const unsubscribe = stores.revision.subscribe((value) => {
      seen.push(value);
    });

    stores.clearHistory();
    unsubscribe();

    // Discovery published revision 1 and the data frame revision 2.
    expect(seen).toEqual([2, 3]);
    const history = stores.streamHistory;
    expect(historyOf(history, "EEG")).toEqual({
      category: "numeric",
      channel_labels: ["a"],
      layoutGeneration: 1,
      timestamps: [],
      values: [[]],
      latest: [1],
      markers: [],
      sampleCount: 2,
    });
    expect(historyOf(history, "M")).toEqual({
      category: "marker",
      channel_labels: ["m0", "m1"],
      layoutGeneration: 1,
      timestamps: [],
      values: [],
      latest: ["x", 1],
      markers: [],
      sampleCount: 1,
    });
    expect(get(stores.streamSamples)).toBe(samples);
    expect(get(stores.orderedStreams)).toBe(ordered);
    expect(get(stores.inactiveStreams)).toBe(inactive);
    expect(inactive).toEqual(["Quiet"]);
    expect(disconnect).not.toHaveBeenCalled();

    connection.emit(JSON.stringify({ streams: [rows(2, 1)] }));
    const after = historyOf(stores.streamHistory, "EEG");
    expect(after.timestamps).toEqual([2]);
    expect(after.values).toEqual([[2]]);
    expect(after.sampleCount).toBe(3);
  });

  it("keeps a string-triggered EEG-typed marker sticky after clearing", () => {
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const labels = ["trig", "code"];
    const stringBatch: StreamData = {
      stream_name: "Trig",
      stream_type: "EEG",
      samples: [["go", 1]],
      timestamps: [0],
      channel_labels: labels,
    };
    const numericBatch: StreamData = {
      ...stringBatch,
      samples: [
        [7, 8],
        [9, 10],
      ],
      timestamps: [1, 2],
    };
    // Negative control: without retained state this batch is plain EEG.
    expect(classifyStream(undefined, numericBatch).category).toBe("eeg");

    connection.emit(JSON.stringify({ streams: [stringBatch] }));
    expect(historyOf(stores.streamHistory, "Trig").category).toBe("marker");
    stores.clearHistory();
    connection.emit(JSON.stringify({ streams: [numericBatch] }));

    expect(historyOf(stores.streamHistory, "Trig")).toEqual({
      category: "marker",
      channel_labels: labels,
      layoutGeneration: 1,
      timestamps: [],
      values: [],
      latest: [9, 10],
      markers: [
        { timestamp: 1, value: 7, channelIndex: 0 },
        { timestamp: 1, value: 8, channelIndex: 1 },
        { timestamp: 2, value: 9, channelIndex: 0 },
        { timestamp: 2, value: 10, channelIndex: 1 },
      ],
      sampleCount: 3,
    });
    expect(get(stores.orderedStreams)).toEqual([numericBatch]);
  });

  it("keeps prototype-named streams as own keys", () => {
    const connection = createFakeConnection();
    const { streamHistory, clearHistory } = createStreamStores(connection);
    connection.emit(JSON.stringify({ streams: [rows(0, 1, "__proto__")] }));

    clearHistory();

    const history = streamHistory;
    expect([...history.keys()]).toEqual(["__proto__"]);
    const proto = historyOf(history, "__proto__");
    expect(proto).toMatchObject({ timestamps: [], values: [[]] });
  });
});

describe("orderedStreams", () => {
  it("orders EEG, other numeric, then markers, by name within each", () => {
    const connection = createFakeConnection();
    const { orderedStreams } = createStreamStores(connection);

    connection.emit(
      JSON.stringify({
        streams: [
          markerRows(0, 1, "B-mark"),
          rows(0, 1, "Z-num"),
          { ...rows(0, 1, "Y-eeg"), stream_type: "eeg" },
          rows(0, 1, "A-num"),
          markerRows(0, 1, "A-mark"),
          { ...rows(0, 1, "X-eeg"), stream_type: "EEG" },
        ],
      }),
    );

    expect(get(orderedStreams).map((stream) => stream.stream_name)).toEqual([
      "X-eeg",
      "Y-eeg",
      "A-num",
      "Z-num",
      "A-mark",
      "B-mark",
    ]);
  });

  it("lists latest batches and reorders when a stream becomes a marker", () => {
    const connection = createFakeConnection();
    const { orderedStreams } = createStreamStores(connection);
    connection.emit(JSON.stringify({ streams: [rows(0, 1, "A"), rows(0, 1)] }));

    const next = { ...rows(1, 1, "A"), samples: [["go"]] };
    connection.emit(JSON.stringify({ streams: [next] }));

    expect(get(orderedStreams)).toEqual([rows(0, 1), next]);
  });

  it("is not populated by discovery and stops with the stores", () => {
    const connection = createFakeConnection();
    const { orderedStreams, stop } = createStreamStores(connection);

    connection.emit(discovered("EEG"));
    expect(get(orderedStreams)).toEqual([]);

    connection.emit(JSON.stringify({ streams: [rows(0, 1)] }));
    stop();
    connection.emit(JSON.stringify({ streams: [rows(1, 1, "B")] }));
    expect(get(orderedStreams)).toEqual([rows(0, 1)]);
  });
});

/** Minimal controllable WebSocket double, mirroring `websocket.test.ts`. */
class MockWebSocket {
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];

  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  send(): void {}

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  emitClose(): void {
    this.onclose?.();
  }

  emitMessage(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }
}

/**
 * Serializes a data frame containing the given stream batches.
 *
 * @param streams - Batches to include in the frame.
 * @returns The JSON frame text.
 */
function frame(...streams: StreamData[]): string {
  return JSON.stringify({ streams });
}

/**
 * Lists the stream names present in every seen-stream store.
 *
 * @param stores - Stores to inspect.
 * @returns Sorted names from samples, history, and display order.
 */
function seenNames(stores: ReturnType<typeof createStreamStores>) {
  return {
    samples: Object.keys(get(stores.streamSamples)).sort(),
    history: [...stores.streamHistory.keys()].sort(),
    ordered: get(stores.orderedStreams).map((stream) => stream.stream_name),
  };
}

describe("seen streams", () => {
  const ALL_SEEN = {
    samples: ["EEG", "M"],
    history: ["EEG", "M"],
    ordered: ["EEG", "M"],
  };

  beforeEach(() => {
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps a quiet marker stream through sparse and empty frames", () => {
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const marker = markerBatch([["go"]]);
    connection.emit(frame(rows(0, 1), marker));

    connection.emit(frame(rows(1, 2)));
    connection.emit(JSON.stringify({ streams: [] }));

    expect(seenNames(stores)).toEqual(ALL_SEEN);
    expect(get(stores.streamSamples).M).toEqual(marker);
    const history = stores.streamHistory;
    expect(historyOf(history, "M").category).toBe("marker");
    expect(historyOf(history, "M").markers).toEqual([
      { timestamp: 0, value: "go", channelIndex: 0 },
    ]);
    expect(historyOf(history, "EEG").timestamps).toEqual([0, 1, 2]);
  });

  it("keeps membership and history across a real socket reconnect", () => {
    const connection = createWebSocketStore("ws://localhost:8765");
    const stores = createStreamStores(connection);
    connection.connect();
    const first = MockWebSocket.instances[0];
    first.open();
    first.emitMessage(frame(rows(0, 1), markerBatch([["go"]])));
    const generation = historyOf(stores.streamHistory, "EEG").layoutGeneration;
    expect(generation).toBeTypeOf("number");
    const visibility = createChannelVisibilityStore();
    visibility.syncLayout("EEG", ["a"], generation);
    visibility.toggle("EEG", 0);

    first.emitClose();
    expect(get(connection)).toBe("closed");
    expect(seenNames(stores)).toEqual(ALL_SEEN);

    connection.connect();
    const second = MockWebSocket.instances[1];
    expect(second.url).toBe("ws://localhost:8765");
    second.open();
    second.emitMessage(frame(rows(1, 1)));

    expect(get(connection)).toBe("open");
    expect(seenNames(stores)).toEqual(ALL_SEEN);
    const history = stores.streamHistory;
    expect(historyOf(history, "EEG").timestamps).toEqual([0, 1]);
    expect(historyOf(history, "EEG").sampleCount).toBe(2);
    expect(historyOf(history, "M").category).toBe("marker");
    expect(historyOf(history, "M").markers).toHaveLength(1);
    stores.clearHistory();
    second.emitMessage(frame(rows(2, 1)));
    expect(historyOf(history, "EEG").layoutGeneration).toBe(generation);
    visibility.syncLayout(
      "EEG",
      ["a"],
      historyOf(history, "EEG").layoutGeneration,
    );
    expect(get(visibility).EEG?.visibleIndices).toEqual([]);
    stores.stop();
  });

  it("keeps membership after clearHistory", () => {
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    connection.emit(frame(rows(0, 1), markerBatch([["go"]])));

    stores.clearHistory();

    expect(seenNames(stores)).toEqual(ALL_SEEN);
  });
});

/**
 * Installs a controllable `requestAnimationFrame`/`cancelAnimationFrame` pair.
 *
 * @returns Helpers to inspect and run queued frame callbacks.
 */
function installFakeFrames() {
  const queued = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const request = vi.fn((callback: FrameRequestCallback) => {
    const id = nextId++;
    queued.set(id, callback);
    return id;
  });
  const cancel = vi.fn((id: number) => {
    queued.delete(id);
  });
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  return {
    request,
    cancel,
    pending: () => queued.size,
    /** Runs callbacks queued before this frame; new requests wait. */
    runFrame: () => {
      const callbacks = [...queued.values()];
      queued.clear();
      callbacks.forEach((callback) => callback(0));
    },
  };
}

/**
 * Records every value a store publishes after subscription.
 *
 * @param store - The store to observe.
 * @param store.subscribe - The store's subscribe function.
 * @returns Values published after the initial one.
 */
function recordUpdates<T>(store: {
  subscribe: (run: (value: T) => void) => () => void;
}): T[] {
  const values: T[] = [];
  let initial = true;
  store.subscribe((value) => {
    if (!initial) {
      values.push(value);
    }
  });
  initial = false;
  return values;
}

describe("frame-coalesced publication", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("counts every unobserved layout change before one coalesced publication", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const visibility = createChannelVisibilityStore();
    const original: StreamData = {
      stream_name: "EEG",
      samples: [],
      timestamps: [],
      channel_labels: ["a", "b"],
    };
    connection.emit(frame(original, rows(0, 1, "Gaze")));
    frames.runFrame();
    const history = historyOf(stores.streamHistory, "EEG");
    const initialGeneration = history.layoutGeneration;
    expect(initialGeneration).toBeTypeOf("number");
    visibility.syncLayout("EEG", history.channel_labels, initialGeneration);
    visibility.toggle("EEG", 1);
    const revisions = recordUpdates(stores.revision);

    // No panel/visibility observer runs between ingestion and publication.
    connection.emit(frame({ ...original, channel_labels: ["b", "a"] }));
    expect(history.layoutGeneration).toBe(Number(initialGeneration) + 1);
    connection.emit(frame(original));
    expect(history.layoutGeneration).toBe(Number(initialGeneration) + 2);
    // Also cover multiple layouts in one wire frame, independent of channel count.
    connection.emit(frame({ ...original, channel_labels: [] }, original));
    expect(history.layoutGeneration).toBe(Number(initialGeneration) + 4);
    expect(historyOf(stores.streamHistory, "Gaze").layoutGeneration).toBe(
      initialGeneration,
    );
    expect(revisions).toEqual([]);
    expect(frames.pending()).toBe(1);
    expect(get(visibility).EEG?.visibleIndices).toEqual([0]);

    frames.runFrame();
    visibility.syncLayout(
      "EEG",
      history.channel_labels,
      history.layoutGeneration,
    );

    expect(revisions).toEqual([2]);
    expect(history.channel_labels).toEqual(original.channel_labels);
    expect(get(visibility).EEG?.visibleIndices).toEqual([0, 1]);
    stores.stop();
  });

  it("updates the map immediately and publishes once per frame", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const revisions = recordUpdates(stores.revision);
    const samples = recordUpdates(stores.streamSamples);
    const ordered = recordUpdates(stores.orderedStreams);
    const marker = markerRows(0, 1);

    connection.emit(frame(rows(0, 12)));
    connection.emit(frame(rows(12, 10), marker));
    connection.emit(frame(rows(22, 5, "B")));

    // Rows 11-21 fill the window; row 10 is the newest row before it.
    const history = historyOf(stores.streamHistory, "EEG");
    expect(history.timestamps).toHaveLength(12);
    expect(history.timestamps[0]).toBe(10);
    expect(history.sampleCount).toBe(22);
    expect(historyOf(stores.streamHistory, "M").markers).toHaveLength(1);
    expect(frames.request).toHaveBeenCalledTimes(1);
    expect(revisions).toEqual([]);
    expect(get(stores.streamSamples)).toEqual({});
    expect(get(stores.orderedStreams)).toEqual([]);

    frames.runFrame();

    expect(revisions).toEqual([1]);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toEqual({
      EEG: rows(12, 10),
      M: marker,
      B: rows(22, 5, "B"),
    });
    expect(ordered).toHaveLength(1);
    expect(ordered[0].map((stream) => stream.stream_name)).toEqual([
      "B",
      "EEG",
      "M",
    ]);
    expect(frames.pending()).toBe(0);
  });

  it("publishes again on succeeding frames only after new input", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);

    connection.emit(frame(rows(0, 1)));
    frames.runFrame();
    frames.runFrame();
    expect(get(stores.revision)).toBe(1);
    expect(frames.pending()).toBe(0);

    connection.emit(frame(rows(1, 1)));
    expect(frames.pending()).toBe(1);
    frames.runFrame();

    expect(get(stores.revision)).toBe(2);
    expect(get(stores.streamSamples).EEG).toEqual(rows(1, 1));
    expect(historyOf(stores.streamHistory, "EEG").timestamps).toEqual([0, 1]);
  });

  it("publishes inactive streams with the revision of their frame", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);

    connection.emit(discovered("EEG", "M"));
    expect(get(stores.inactiveStreams)).toEqual([]);
    expect(frames.pending()).toBe(1);
    frames.runFrame();
    expect(get(stores.inactiveStreams)).toEqual(["EEG", "M"]);
    expect(get(stores.revision)).toBe(1);

    connection.emit(frame(rows(0, 1)));
    // Active and inactive lists change together, never showing EEG in both.
    expect(get(stores.inactiveStreams)).toEqual(["EEG", "M"]);
    expect(get(stores.orderedStreams)).toEqual([]);
    frames.runFrame();
    expect(get(stores.inactiveStreams)).toEqual(["M"]);
    expect(get(stores.orderedStreams)).toEqual([rows(0, 1)]);
    expect(get(stores.revision)).toBe(2);

    connection.emit(discovered("EEG", "M"));
    expect(frames.pending()).toBe(0);
  });

  it("publishes synchronously without requestAnimationFrame", () => {
    expect(globalThis.requestAnimationFrame).toBeUndefined();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);

    connection.emit(frame(rows(0, 1)));
    connection.emit(frame(rows(1, 1)));

    expect(get(stores.revision)).toBe(2);
    expect(get(stores.streamSamples)).toEqual({ EEG: rows(1, 1) });
  });

  it("clears before a pending frame with a single publication", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const map = stores.streamHistory;
    const revisions = recordUpdates(stores.revision);

    connection.emit(frame(rows(0, 2), markerRows(0, 1)));
    stores.clearHistory();
    connection.emit(frame(rows(2, 1)));
    stores.clearHistory();
    stores.clearHistory();

    expect(frames.request).toHaveBeenCalledTimes(1);
    expect(stores.streamHistory).toBe(map);
    expect(historyOf(map, "EEG")).toMatchObject({
      timestamps: [],
      values: [[]],
      latest: [2],
      sampleCount: 3,
    });
    expect(historyOf(map, "M")).toMatchObject({ markers: [], latest: ["e0"] });

    frames.runFrame();

    expect(revisions).toEqual([1]);
    expect(get(stores.streamSamples)).toEqual({
      EEG: rows(2, 1),
      M: markerRows(0, 1),
    });
  });

  it("keeps data received after a clear in the same frame", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    connection.emit(frame(rows(0, 2)));
    frames.runFrame();
    const samples = get(stores.streamSamples);
    const ordered = get(stores.orderedStreams);

    stores.clearHistory();
    frames.runFrame();
    expect(get(stores.revision)).toBe(2);
    expect(get(stores.streamSamples)).toBe(samples);
    expect(get(stores.orderedStreams)).toBe(ordered);

    stores.clearHistory();
    connection.emit(frame(rows(2, 1)));
    frames.runFrame();

    expect(get(stores.revision)).toBe(3);
    expect(historyOf(stores.streamHistory, "EEG").timestamps).toEqual([2]);
    expect(get(stores.streamSamples).EEG).toEqual(rows(2, 1));
  });

  it("retains seen streams through sparse and empty frames", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);

    connection.emit(frame(rows(0, 1), markerRows(0, 1)));
    frames.runFrame();
    connection.emit(frame(rows(1, 1)));
    connection.emit(JSON.stringify({ streams: [] }));
    frames.runFrame();

    expect(seenNames(stores)).toEqual({
      samples: ["EEG", "M"],
      history: ["EEG", "M"],
      ordered: ["EEG", "M"],
    });
    expect(historyOf(stores.streamHistory, "EEG").timestamps).toEqual([0, 1]);
  });

  it("retains data across a real socket reconnect with pending frames", () => {
    const frames = installFakeFrames();
    MockWebSocket.instances = [];
    vi.stubGlobal("WebSocket", MockWebSocket);
    const connection = createWebSocketStore("ws://localhost:8765");
    const stores = createStreamStores(connection);
    connection.connect();
    MockWebSocket.instances[0].open();
    MockWebSocket.instances[0].emitMessage(frame(rows(0, 1), markerRows(0, 1)));
    MockWebSocket.instances[0].emitClose();
    connection.connect();
    MockWebSocket.instances[1].open();
    MockWebSocket.instances[1].emitMessage(frame(rows(1, 1)));
    frames.runFrame();

    expect(get(stores.revision)).toBe(1);
    expect(seenNames(stores).ordered).toEqual(["EEG", "M"]);
    expect(historyOf(stores.streamHistory, "EEG").sampleCount).toBe(2);
    stores.stop();
  });

  it("cancels the pending frame on stop and ignores later input", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    connection.emit(frame(rows(0, 1)));
    frames.runFrame();
    connection.emit(frame(rows(1, 1)));

    stores.stop();
    connection.emit(frame(rows(2, 1, "B")));
    stores.clearHistory();
    frames.runFrame();

    expect(frames.cancel).toHaveBeenCalledTimes(1);
    expect(frames.request).toHaveBeenCalledTimes(2);
    expect(get(stores.revision)).toBe(1);
    expect(get(stores.streamSamples)).toEqual({ EEG: rows(0, 1) });
    expect([...stores.streamHistory.keys()]).toEqual(["EEG"]);
    expect(historyOf(stores.streamHistory, "EEG").sampleCount).toBe(2);
  });

  it("publishes prototype-named streams as own keys", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);

    connection.emit(frame(rows(0, 1, "__proto__"), rows(0, 1, "constructor")));
    connection.emit(frame(rows(1, 1, "__proto__")));
    frames.runFrame();

    const samples = get(stores.streamSamples);
    expect(Object.keys(samples)).toEqual(["__proto__", "constructor"]);
    expect(Object.getPrototypeOf(samples)).toBe(Object.prototype);
    expect(
      Object.getOwnPropertyDescriptor(samples, "__proto__")?.value,
    ).toEqual(rows(1, 1, "__proto__"));
    expect(historyOf(stores.streamHistory, "__proto__").sampleCount).toBe(2);
    expect(seenNames(stores).ordered).toEqual(["__proto__", "constructor"]);
  });
});

describe("reentrant publication", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("defers a clear requested by a subscriber to the next frame", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const seen: number[] = [];
    stores.revision.subscribe((value) => {
      seen.push(value);
      if (value === 1) {
        stores.clearHistory();
      }
    });

    connection.emit(frame(rows(0, 1)));
    frames.runFrame();
    expect(seen).toEqual([0, 1]);
    expect(frames.pending()).toBe(1);

    frames.runFrame();
    expect(seen).toEqual([0, 1, 2]);
    expect(historyOf(stores.streamHistory, "EEG").timestamps).toEqual([]);
  });

  it("runs synchronous reentrant requests in order without nesting", () => {
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const events: string[] = [];
    stores.revision.subscribe((value) => {
      events.push(`start ${value}`);
      if (value === 1) {
        stores.clearHistory();
      }
      events.push(`end ${value}`);
    });

    connection.emit(frame(rows(0, 1)));

    expect(events).toEqual([
      "start 0",
      "end 0",
      "start 1",
      "end 1",
      "start 2",
      "end 2",
    ]);
  });

  it("stops publishing when a subscriber stops during a flush", () => {
    const frames = installFakeFrames();
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const orderedUpdates = recordUpdates(stores.orderedStreams);
    stores.streamSamples.subscribe((value) => {
      if (Object.keys(value).length > 0) {
        stores.stop();
      }
    });

    connection.emit(frame(rows(0, 1)));
    frames.runFrame();
    connection.emit(frame(rows(1, 1)));
    frames.runFrame();

    expect(orderedUpdates).toHaveLength(1);
    expect(get(stores.revision)).toBe(1);
    expect(frames.pending()).toBe(0);
    expect(historyOf(stores.streamHistory, "EEG").timestamps).toEqual([0]);
  });
});

describe("reentrant input during publication", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * Creates stores whose `streamSamples` subscriber injects stream B once,
   * recording every published sample and ordered snapshot.
   *
   * @returns The connection, stores, and recorded publications.
   */
  function injectingStores() {
    const connection = createFakeConnection();
    const stores = createStreamStores(connection);
    const samples: string[][] = [];
    const ordered: (StreamData | undefined)[][] = [];
    let injected = false;
    stores.streamSamples.subscribe((value) => {
      if (Object.keys(value).length > 0 && !injected) {
        injected = true;
        connection.emit(frame(rows(0, 1, "B")));
      }
    });
    stores.streamSamples.subscribe((value) => {
      samples.push(Object.keys(value).sort());
    });
    stores.orderedStreams.subscribe((value) => {
      ordered.push(value);
    });
    return { connection, stores, samples, ordered };
  }

  /**
   * Asserts each published ordering is defined and matches its samples.
   *
   * @param samples - Recorded sample-name snapshots.
   * @param ordered - Recorded ordered snapshots.
   */
  function expectConsistent(
    samples: string[][],
    ordered: (StreamData | undefined)[][],
  ): void {
    expect(ordered).toHaveLength(samples.length);
    ordered.forEach((list, i) => {
      expect(list.every((stream) => stream !== undefined)).toBe(true);
      expect(list.map((stream) => stream?.stream_name).sort()).toEqual(
        samples[i],
      );
    });
  }

  it("defers a subscriber-injected stream to the next frame", () => {
    const frames = installFakeFrames();
    const { connection, stores, samples, ordered } = injectingStores();

    connection.emit(frame(rows(0, 1, "A")));
    frames.runFrame();
    expect(get(stores.revision)).toBe(1);
    expect(samples.at(-1)).toEqual(["A"]);
    expect(frames.pending()).toBe(1);

    frames.runFrame();
    expect(get(stores.revision)).toBe(2);
    expect(samples.at(-1)).toEqual(["A", "B"]);
    expectConsistent(samples, ordered);
  });

  it("publishes a subscriber-injected stream next when synchronous", () => {
    const { connection, stores, samples, ordered } = injectingStores();

    connection.emit(frame(rows(0, 1, "A")));

    expect(get(stores.revision)).toBe(2);
    expect(samples).toEqual([[], ["A"], ["A", "B"]]);
    expectConsistent(samples, ordered);
  });
});
