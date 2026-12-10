/** Unit tests for the WebSocket protocol module. */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_WS_URL,
  discoverCommand,
  isDataFrame,
  isDiscoverResult,
  parseServerMessage,
  type ServerMessage,
  type StreamData,
} from "$lib/protocol";

const numericStream: StreamData = {
  stream_name: "EEG",
  samples: [
    [1, 2],
    [3, 4],
  ],
  timestamps: [10, 10.004],
  channel_labels: ["a", "b"],
  stream_type: "EEG",
  channel_units: ["uV", "uV"],
  nominal_srate: 250,
};

const markerStream: StreamData = {
  stream_name: "Markers",
  samples: [["start"], ["stop"]],
  timestamps: [10, 11],
  channel_labels: ["event"],
};

const invalidStreamEntries = [
  null,
  42,
  {},
  { ...numericStream, stream_name: undefined },
  { ...numericStream, stream_name: 42 },
  { ...numericStream, samples: undefined },
  { ...numericStream, samples: {} },
  { ...numericStream, samples: [1, 2] },
  { ...numericStream, samples: [[true, 2]] },
  { ...numericStream, samples: [[1], [3, 4]] },
  {
    ...numericStream,
    samples: [
      [1, 2],
      [3, 4, 5],
    ],
  },
  { ...numericStream, timestamps: undefined },
  { ...numericStream, timestamps: ["invalid"] },
  { ...numericStream, timestamps: [10] },
  { ...numericStream, timestamps: [10, 11, 12] },
  { ...numericStream, channel_labels: [42] },
  { ...numericStream, stream_type: 42 },
  { ...numericStream, stream_type: null },
  { ...numericStream, channel_units: null },
  { ...numericStream, channel_units: "uV" },
  { ...numericStream, channel_units: [42] },
  { ...numericStream, channel_units: ["uV", 42] },
  { ...numericStream, channel_units: ["uV"] },
  { ...numericStream, channel_units: ["uV", "uV", "uV"] },
  { ...numericStream, nominal_srate: -1 },
  { ...numericStream, nominal_srate: "250" },
  { ...numericStream, nominal_srate: null },
];

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("discoverCommand", () => {
  it("builds the discover command payload", () => {
    expect(discoverCommand()).toEqual({ command: "discover" });
  });
});

describe("DEFAULT_WS_URL", () => {
  it("points at the backend default endpoint", () => {
    expect(DEFAULT_WS_URL).toBe("ws://localhost:8765");
  });
});

describe("parseServerMessage", () => {
  it("parses a discover_result message", () => {
    const raw = JSON.stringify({
      type: "discover_result",
      streams: ["EEG", "Markers"],
    });

    expect(parseServerMessage(raw)).toEqual({
      type: "discover_result",
      streams: ["EEG", "Markers"],
    });
  });

  it("parses a batched numeric frame with metadata", () => {
    const frame = { streams: [numericStream] };

    expect(parseServerMessage(JSON.stringify(frame))).toEqual(frame);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("parses a marker batch without optional metadata or string coercion", () => {
    const frame = { streams: [markerStream] };

    expect(parseServerMessage(JSON.stringify(frame))).toEqual(frame);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("parses an empty data frame", () => {
    expect(parseServerMessage(JSON.stringify({ streams: [] }))).toEqual({
      streams: [],
    });
  });

  it("accepts empty sample rows for a stream with no channels", () => {
    const stream = {
      stream_name: "Empty",
      samples: [[], []],
      timestamps: [10, 11],
      channel_labels: [],
    };

    expect(parseServerMessage(JSON.stringify({ streams: [stream] }))).toEqual({
      streams: [stream],
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each(["1e400", "-1e400"])(
    "accepts overflowed numeric sample value %s",
    (sampleValue) => {
      const raw = `{
        "streams": [{
          "stream_name": "Overflow",
          "samples": [[${sampleValue}]],
          "timestamps": [10],
          "channel_labels": ["a"]
        }]
      }`;

      expect(parseServerMessage(raw)).toEqual({
        streams: [
          {
            stream_name: "Overflow",
            samples: [[sampleValue === "1e400" ? Infinity : -Infinity]],
            timestamps: [10],
            channel_labels: ["a"],
          },
        ],
      });
      expect(console.warn).not.toHaveBeenCalled();
    },
  );

  it("decodes null sample values (missing data) as NaN and keeps the stream", () => {
    const raw = JSON.stringify({
      streams: [
        {
          ...numericStream,
          samples: [
            [null, 2],
            [3, null],
          ],
        },
        markerStream,
      ],
    });

    expect(parseServerMessage(raw)).toEqual({
      streams: [
        {
          ...numericStream,
          samples: [
            [NaN, 2],
            [3, NaN],
          ],
        },
        markerStream,
      ],
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("accepts LSL's irregular rate of zero", () => {
    const frame = { streams: [{ ...numericStream, nominal_srate: 0 }] };

    expect(parseServerMessage(JSON.stringify(frame))).toEqual(frame);
    expect(console.warn).not.toHaveBeenCalled();
  });

  it.each(invalidStreamEntries)(
    "drops an invalid entry without discarding valid streams (%j)",
    (entry) => {
      const raw = JSON.stringify({
        streams: [numericStream, entry, markerStream],
      });

      expect(parseServerMessage(raw)).toEqual({
        streams: [numericStream, markerStream],
      });
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(
        "Dropped invalid stream entries from WebSocket data frame",
        1,
      );
    },
  );

  it("returns an empty data frame when every stream entry is invalid", () => {
    const raw = JSON.stringify({ streams: [null, {}] });

    expect(parseServerMessage(raw)).toEqual({ streams: [] });
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "Dropped invalid stream entries from WebSocket data frame",
      2,
    );
  });

  it("returns null for invalid JSON", () => {
    expect(parseServerMessage("not json")).toBeNull();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "Received invalid WebSocket JSON",
    );
  });

  it.each([
    null,
    42,
    true,
    { foo: "bar" },
    { streams: null },
    { type: "discover_result", streams: ["EEG", 42] },
  ])("returns null for an invalid message (%j)", (message) => {
    expect(parseServerMessage(JSON.stringify(message))).toBeNull();
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "Received an invalid WebSocket server message",
    );
  });

  it.each(["1e400", "-1e400"])(
    "drops a stream with timestamp %s while retaining valid sibilings",
    (timestamp) => {
      const invalid = `{
        "stream_name": "Invalid",
        "samples": [[1]],
        "timestamps": [${timestamp}],
        "channel_labels": ["a"]
      }`;
      const raw = `{
        "streams": [${invalid}, ${JSON.stringify(numericStream)}]
      }`;

      expect(parseServerMessage(raw)).toEqual({
        streams: [numericStream],
      });
      expect(console.warn).toHaveBeenCalledExactlyOnceWith(
        "Dropped invalid stream entries from WebSocket data frame",
        1,
      );
    },
  );

  it.each(["NaN", "Infinity", "-Infinity"])(
    "reads Python's non-standard %s token as a missing sample value",
    (token) => {
      const gaze = `{
        "stream_name": "Gaze",
        "samples": [[${token}, 2], [3, -4]],
        "timestamps": [10, 11],
        "channel_labels": ["x", "y"]
      }`;
      const raw = `{
        "streams": [${gaze}, ${JSON.stringify(numericStream)}]
      }`;

      expect(parseServerMessage(raw)).toEqual({
        streams: [
          {
            stream_name: "Gaze",
            samples: [
              [NaN, 2],
              [3, -4],
            ],
            timestamps: [10, 11],
            channel_labels: ["x", "y"],
          },
          numericStream,
        ],
      });
      expect(console.warn).not.toHaveBeenCalled();
    },
  );

  it("drops a stream whose timestamp or rate is NaN, keeping siblings", () => {
    const badTime = `{
      "stream_name": "BadTime",
      "samples": [[1]],
      "timestamps": [NaN],
      "channel_labels": ["a"]
    }`;
    const badRate = `{
      "stream_name": "BadRate",
      "samples": [[1]],
      "timestamps": [10],
      "channel_labels": ["a"],
      "nominal_srate": NaN
    }`;
    const raw = `{
      "streams": [${badTime}, ${badRate}, ${JSON.stringify(markerStream)}]
    }`;

    expect(parseServerMessage(raw)).toEqual({ streams: [markerStream] });
    expect(console.warn).toHaveBeenCalledExactlyOnceWith(
      "Dropped invalid stream entries from WebSocket data frame",
      2,
    );
  });

  it("keeps token spellings inside strings, including after escaped quotes", () => {
    // A raw template keeps JSON's escapes: \" inside a string, then \\ that
    // ends one just before its closing quote.
    const raw = String.raw`{
      "streams": [{
        "stream_name": "Say \"NaN\"",
        "samples": [["NaN"], ["-Infinity \\"], [NaN]],
        "timestamps": [1, 2, 3],
        "channel_labels": ["Infinity"]
      }]
    }`;

    expect(parseServerMessage(raw)).toEqual({
      streams: [
        {
          stream_name: 'Say "NaN"',
          samples: [["NaN"], ["-Infinity \\"], [NaN]],
          timestamps: [1, 2, 3],
          channel_labels: ["Infinity"],
        },
      ],
    });
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("still rejects a payload that is invalid for other reasons", () => {
    expect(parseServerMessage('{"streams": [NaN,]}')).toBeNull();
    expect(parseServerMessage('{"streams": [Nonsense]}')).toBeNull();
    expect(console.warn).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledWith(
      "Received invalid WebSocket JSON",
    );
  });
});

describe("isDiscoverResult", () => {
  it("returns true for a discover_result message", () => {
    const message: ServerMessage = { type: "discover_result", streams: [] };

    expect(isDiscoverResult(message)).toBe(true);
  });

  it("returns false for a data frame message", () => {
    const message: ServerMessage = { streams: [] };

    expect(isDiscoverResult(message)).toBe(false);
  });
});

describe("isDataFrame", () => {
  it("returns true for a data frame message", () => {
    const message: ServerMessage = { streams: [] };

    expect(isDataFrame(message)).toBe(true);
  });

  it("returns false for a discover_result message", () => {
    const message: ServerMessage = { type: "discover_result", streams: [] };

    expect(isDataFrame(message)).toBe(false);
  });

  it("returns true for a frame containing numeric and marker batches", () => {
    expect(isDataFrame({ streams: [numericStream, markerStream] })).toBe(true);
  });
});
