# MoBI-View Frontend

SvelteKit frontend for the MoBI-View browser UI.

The app is built as static HTML, JavaScript, and CSS with `@sveltejs/adapter-static`.
Production assets are emitted directly to `../src/MoBI_View/web/static`, which is
the directory served by the Python WebSocket/HTTP server.

UI styling uses Tailwind CSS v4, with shadcn-svelte components (backed by
bits-ui) in `src/lib/components/ui` and charts drawn by uPlot.

## Commands

```sh
npm run dev
npm run check
npm run format:check
npm test
npm run build
```

## Dashboard

The page (`src/routes/+page.svelte`) has a sidebar, a top bar, and a content
area:

- The sidebar lists streams that have sent data, EEG streams in their own group
  above the others. Below them, dimmed, are the inactive streams: streams the
  server polls that have not sent samples since the page loaded. An inactive
  stream joins the others when its first samples arrive. The footer shows the
  connection state.
- The top bar names the current view and counts streams, channels, and
  inactive streams. **Clear** empties every stream's retained history;
  **Discover** asks the server to look for new LSL streams, and reads
  **Discovering…** until it replies. Discovery runs only on request. While the
  connection is lost, a banner offers **Reconnect**; the page also retries on
  its own.
- **All streams** shows every stream with data as a compact card, EEG at full
  width. Selecting a stream shows its full-size card, with latest readings; an
  inactive stream's view waits for its first samples.

Each card (`src/lib/components/stream-panel.svelte`) shows the stream's type,
channel count, and the rate measured over its retained window, then its chart
or marker feed and its channel toggles. EEG cards can switch between stacked
and overlaid traces, draw every trace and swatch in one gray, and, when
stacked, scale amplitude. Stacked traces are high-passed at 0.5 Hz for display
and are not clipped to their lanes, so a large excursion crosses its
neighbours. A stream's channel selection and display choices are shared by its
overview and full-size cards.

## Backend Contract

During local development, the frontend expects the Python server to be available at
`ws://localhost:8765`.

The current backend message contract is:

- Send discovery command: `{"command":"discover"}`
- Receive discovery response: `{"type":"discover_result","streams":[...]}`,
  naming the streams discovery added. The server also sends one right after
  each connection, naming every stream it polls, so streams that have not sent
  samples yet can be listed.
- Receive broadcast frame: `{"streams":[{"stream_name":"...","samples":[[1,2]],"timestamps":[10],"channel_labels":["a","b"]}]}`

Each `samples` row contains numeric channel values or marker strings, with one
timestamp per row. `stream_type`, `channel_units`, and `nominal_srate` (the
declared rate in Hz, 0 for irregular streams) are optional. Missing values may
arrive as `null` or as the `NaN`, `Infinity`, and `-Infinity` tokens Python's
JSON encoder writes, which standard JSON lacks; both decode as `NaN`. Invalid
stream entries are dropped with a warning without discarding valid entries in
the frame.

Timestamps are seconds on each source computer's LSL clock, not Unix time, and
arrive without clock-offset correction, so compare them only within a stream;
charts label them relative to the newest sample. Each frame carries only the
samples pulled since the previous one, so the browser keeps each stream's
history (see Stream Stores) and a page that connects later starts empty.

## Stream Stores

`src/lib/stores/streams.ts` exposes stores fed by the WebSocket connection:

Incoming data updates internal state and `streamHistory` immediately.
`revision`, `streamSamples`, `orderedStreams`, and `inactiveStreams` publish
together at most once per `requestAnimationFrame`; without
`requestAnimationFrame` they publish synchronously.

- `revision`: a number that increments on every publication, including after
  `clearHistory()`; read `streamHistory` when it changes.
- `streamSamples`: the most recent raw batch per stream, including empty
  batches, as of the last publication.
- `streamHistory`: a plain, non-reactive `ReadonlyMap` keyed by stream name
  holding a bounded rolling window per stream; the map keeps its identity:
  - `category`: `eeg`, `numeric`, or `marker` (see Classification below).
  - `timestamps`: retained row timestamps, oldest first (numeric streams only).
  - `values`: one numeric array per channel, aligned with `timestamps`;
    non-finite numbers are stored as `NaN`. Empty for marker streams.
  - `markers`: `{ timestamp, value, channelIndex }` events for marker streams,
    one per channel per row in row-then-channel order. `value` keeps the
    received number or string; `channelIndex` is the zero-based originating
    channel, labelled by `channel_labels[channelIndex]`. Empty for numeric
    streams.
  - `latest`: the raw final row of the most recent non-empty batch; empty
    until data arrives. Empty batches keep it.
  - `sampleCount`: cumulative rows received, unaffected by trimming, resets,
    or clearing.
  - `channel_labels`: the stream's current channel layout.
  - `nominalSrate`: the declared rate from the latest batch that carried one.
    Charts spread samples stamped less than half a period apart (a chunk
    stamped at once) evenly back to the previous chunk, and keep other
    samples' own timestamps, so sources that run slower than they declare
    draw no false gaps.
  - `highPassed`: EEG only; each channel after a causal 0.5 Hz high-pass
    (`EEG_HIGH_PASS_HZ`), aligned with `values`, for stacked display.

  Numeric streams keep the rows of their newest `WINDOW_SECONDS` (10 s,
  counted back from their newest timestamp) plus the newest row before them,
  so traces reach the window's edge, and never more than `MAX_POINTS`
  (20,000) rows; every chart spans that same window whatever the stream's
  rate. Marker streams keep at most `MAX_MARKERS` (250) newest events (not
  rows), so the oldest retained event may start mid-row by design. Old rows
  are trimmed once per batch. If a stream's `channel_labels`, `stream_type`, or
  category change, retained buffers (including markers, so `channelIndex`
  never points at a stale label) and `latest` reset while `sampleCount`
  continues; a stream that becomes a marker keeps no numeric rows and stores
  its whole current batch as events. A numeric batch that starts at or before
  the newest retained timestamp resets the same way: its source restarted on
  an earlier clock, for example after its computer rebooted or when a recording
  is replayed again. History objects and arrays are mutated in place.

- `orderedStreams`: latest batches in display order, shared by the sidebar and
  the overview: EEG first, other numeric next, markers last, ties by stream
  name.
- `clearHistory()`: empties every stream's `timestamps`, `values` (keeping one
  empty column per numeric channel), and `markers`. `latest`, `sampleCount`,
  classification, `streamSamples`, `orderedStreams`, `inactiveStreams`, and the
  connection are untouched; new data appends normally. Consumers are notified
  through the next `revision` publication.
- `inactiveStreams`: names announced by discovery responses that have not sent
  a batch yet, sorted by code unit. Names accumulate across responses and
  reconnects; a name leaves the list with its stream's first batch, published
  with the same revision that adds it to `orderedStreams`. Discovery does not
  populate sample or history stores.

`stopStreamStores` (or `stop` from `createStreamStores`) cancels any pending
publication and ends all updates; already received history is kept.

### Seen Streams

Stream lists hold every stream seen in a data frame for the lifetime of the
store instance (the page load for the app-wide stores), not only streams that
are currently sending. A stream is never removed because a frame omits it:
sparse or empty frames, quiet marker streams, and WebSocket reconnects keep
existing entries, which update again when new data arrives. `clearHistory()`
clears buffers, not membership. There is no expiry or removal API.

### Classification

`src/lib/stream-classification.ts` classifies each stream. A case-insensitive
`Markers` `stream_type` or any string sample makes it a marker stream; it stays
one until its channel layout or `stream_type` changes. Otherwise a
case-insensitive `EEG` type is `eeg` and anything else is `numeric`.

## Static Build

```sh
npm run build
```

After building, run `uv run mobi-view` from the repository root and open
`http://localhost:8765` to view the static frontend served by Python.
