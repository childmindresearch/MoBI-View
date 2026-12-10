/**
 * WebSocket protocol definitions shared between the MoBI-View frontend and the
 * Python backend.
 *
 * The shapes here mirror the messages implemented in `MoBI_View.web.server`
 * (command handling) and `MoBI_View.web.broadcaster` (data frames). Keep this
 * file in sync with those modules whenever the wire format changes.
 */

/** Default WebSocket endpoint exposed by the Python backend. */
export const DEFAULT_WS_URL = "ws://localhost:8765";

/** Discovery request asking the backend to resolve LSL streams. */
export interface DiscoverCommand {
  command: "discover";
}

/** Any command the client may send to the server. */
export type ClientCommand = DiscoverCommand;

/**
 * Names of streams the server polls: in reply to `discover`, the streams that
 * discovery added; right after connecting, every stream already polled. Either
 * way a listed stream may not have sent any samples yet.
 */
export interface DiscoverResultMessage {
  type: "discover_result";
  streams: string[];
}

/** A numeric channel value or a string marker. */
export type SampleValue = number | string;

/** A stream's sample-major batch (one row per sample) and metadata. */
export interface StreamData {
  stream_name: string;
  /**
   * Missing numeric values are NaN. Standard JSON cannot encode NaN or
   * Infinity: the Python backend writes them as `NaN`/`Infinity` tokens, which
   * `parseServerMessage` reads as missing, as it does null.
   */
  samples: SampleValue[][];
  /**
   * Source-assigned times in seconds, one per sample row, without dejittering.
   * Usually the source's LSL clock, but some devices use another clock (such as
   * Unix time), so compare timestamps only within a stream.
   */
  timestamps: number[];
  channel_labels: string[];
  stream_type?: string;
  channel_units?: string[];
  /** Declared sampling rate in Hz; 0 marks an irregular stream. */
  nominal_srate?: number;
}

/** A stream record as sent, before missing values are decoded. */
type WireStreamData = Omit<StreamData, "samples"> & {
  samples: (SampleValue | null)[][];
};

/**
 * Periodic data frame broadcast to every connected client.
 *
 * Unlike `DiscoverResultMessage`, the backend (`Broadcaster.format_frame`)
 * sends this without a `type` field, so it is identified by shape rather
 * than by a tag.
 */
export interface DataFrameMessage {
  streams: StreamData[];
}

/** Any message the server may send to the client. */
export type ServerMessage = DiscoverResultMessage | DataFrameMessage;

/**
 * Builds the discovery command payload.
 *
 * @returns The `discover` command object ready to be serialised.
 */
export function discoverCommand(): DiscoverCommand {
  return { command: "discover" };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item: unknown) => typeof item === "string")
  );
}

/** Python's `json.dumps` spellings of non-finite floats. */
const NON_FINITE_TOKENS = ["NaN", "Infinity", "-Infinity"] as const;

/**
 * Rewrites the `NaN`, `Infinity`, and `-Infinity` tokens that Python's
 * `json.dumps` writes for non-finite floats as `null`, so `JSON.parse` accepts
 * the payload. Text inside string literals, such as a marker reading "NaN", is
 * left untouched.
 *
 * @param raw - A JSON payload that may contain the non-standard tokens.
 * @returns The payload with each token outside strings replaced by `null`.
 */
function replaceNonFiniteTokens(raw: string): string {
  let result = "";
  let copied = 0;
  let inString = false;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (inString) {
      if (char === "\\") index++;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    // Outside strings, only these tokens start with N or I; "-" also starts
    // negative numbers, which match no token.
    if (char !== "N" && char !== "I" && char !== "-") continue;
    const token = NON_FINITE_TOKENS.find((candidate) =>
      raw.startsWith(candidate, index),
    );
    if (token === undefined) continue;
    result += `${raw.slice(copied, index)}null`;
    index += token.length - 1;
    copied = index + 1;
  }
  return result + raw.slice(copied);
}

/**
 * Checks a stream record's name, channel labels, sample-major rows, and
 * timestamps. Each row must match the channel count and contain only numbers,
 * strings, or null (a missing value); timestamps must match the sample count
 * and be finite. Optional `stream_type`, `channel_units`, and `nominal_srate`
 * are validated when present, with units matching the channel count and a
 * finite, non-negative rate. This type predicate narrows valid values to the
 * wire shape, whose null values `decodeMissingValues` converts.
 */
function isStreamData(value: unknown): value is WireStreamData {
  if (!isRecord(value) || !isStringArray(value.channel_labels)) {
    return false;
  }

  const channelCount = value.channel_labels.length;
  const samples = value.samples;
  const timestamps = value.timestamps;
  const streamType = value.stream_type;
  const channelUnits = value.channel_units;
  const nominalSrate = value.nominal_srate;

  const hasValidName = typeof value.stream_name === "string";
  const hasValidSamples =
    Array.isArray(samples) &&
    samples.every(
      (sample: unknown) =>
        Array.isArray(sample) &&
        sample.length === channelCount &&
        sample.every(
          (channelValue: unknown) =>
            channelValue === null ||
            typeof channelValue === "number" ||
            typeof channelValue === "string",
        ),
    );
  const hasValidTimestamps =
    Array.isArray(samples) &&
    Array.isArray(timestamps) &&
    timestamps.length === samples.length &&
    timestamps.every(
      (timestamp: unknown) =>
        typeof timestamp === "number" && Number.isFinite(timestamp),
    );
  const hasValidStreamType =
    streamType === undefined || typeof streamType === "string";
  const hasValidChannelUnits =
    channelUnits === undefined ||
    (isStringArray(channelUnits) && channelUnits.length === channelCount);
  const hasValidNominalSrate =
    nominalSrate === undefined ||
    (typeof nominalSrate === "number" &&
      Number.isFinite(nominalSrate) &&
      nominalSrate >= 0);

  return (
    hasValidName &&
    hasValidSamples &&
    hasValidTimestamps &&
    hasValidStreamType &&
    hasValidChannelUnits &&
    hasValidNominalSrate
  );
}

/**
 * Restores missing numeric values (sent as null) to NaN, so downstream code
 * only has to handle non-finite numbers.
 *
 * @param stream - A validated wire record.
 * @returns The record with null sample values replaced by NaN.
 */
function decodeMissingValues(stream: WireStreamData): StreamData {
  return {
    ...stream,
    samples: stream.samples.map((row) => row.map((value) => value ?? NaN)),
  };
}

/**
 * Narrows a server message to a discovery result.
 *
 * @param message - The decoded server message.
 * @returns True when the message is a `discover_result`.
 */
export function isDiscoverResult(
  message: ServerMessage,
): message is DiscoverResultMessage {
  return (message as DiscoverResultMessage).type === "discover_result";
}

/**
 * Narrows a server message to a periodic data frame.
 *
 * @param message - The decoded server message.
 * @returns True when the message is a data frame.
 */
export function isDataFrame(
  message: ServerMessage,
): message is DataFrameMessage {
  // Data frames carry no `type` tag, so the absence of the discover_result
  // tag combined with a `streams` array identifies one.
  return (
    (message as DiscoverResultMessage).type !== "discover_result" &&
    Array.isArray((message as DataFrameMessage).streams)
  );
}

/**
 * Parses a raw WebSocket payload into a typed server message.
 *
 * @param raw - The raw string payload from a WebSocket `message` event.
 * @returns A `DiscoverResultMessage`, a `DataFrameMessage`, or null when
 *   `raw` is not valid JSON, is not an object, or matches neither shape.
 *   Python's `NaN`, `Infinity`, and `-Infinity` tokens are accepted as null.
 *   Invalid stream entries are omitted without discarding valid siblings, and
 *   null sample values are decoded as NaN.
 */
export function parseServerMessage(raw: string): ServerMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    // Only payloads JSON.parse rejects pay for the token scan.
    try {
      parsed = JSON.parse(replaceNonFiniteTokens(raw));
    } catch (retryError) {
      if (!(retryError instanceof SyntaxError)) {
        throw retryError;
      }
      console.warn("Received invalid WebSocket JSON");
      return null;
    }
  }

  if (!isRecord(parsed)) {
    console.warn("Received an invalid WebSocket server message");
    return null;
  }

  if (parsed.type === "discover_result" && isStringArray(parsed.streams)) {
    return { type: "discover_result", streams: parsed.streams };
  }

  if (parsed.type !== "discover_result" && Array.isArray(parsed.streams)) {
    const streams = parsed.streams
      .filter(isStreamData)
      .map(decodeMissingValues);
    const droppedEntries = parsed.streams.length - streams.length;
    if (droppedEntries > 0) {
      console.warn(
        "Dropped invalid stream entries from WebSocket data frame",
        droppedEntries,
      );
    }
    return { streams };
  }

  console.warn("Received an invalid WebSocket server message");
  return null;
}
