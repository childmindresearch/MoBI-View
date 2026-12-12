<!--
@component
Card for one stream: its chart or marker feed, latest readings, and channel
toggles.

The header names the stream with its type, channel count, and measured rate.
EEG adds stacked-view and grayscale toggles and, while stacked, amplitude
controls. The Live badge becomes Resume live while the user inspects a zoomed
range. A full-size card grows to show every stacked lane. `compact` renders
the denser overview card, without the readings grid, and scrolls a tall
stacked chart inside it.
A marker stream shows its channel toggles only when it has more than one
channel to filter. A marker stream of key presses and releases, such as
keylog-lsl's, shows a keyboard instead of its marker feed, without toggles.
-->
<script lang="ts" module>
  import { SvelteMap } from "svelte/reactivity";

  import type { StreamChartMode } from "$lib/components/stream-panel-data";

  // Display choices belong to streams, so the overview and focused cards of a
  // stream share them and they survive remounts.
  /** Explicit EEG presentation per stream name. */
  const modes = new SvelteMap<string, StreamChartMode>();
  /** Stacked amplitude multiplier per stream name. */
  const gains = new SvelteMap<string, number>();
  /** Refit requests per stream name; the chart holds its lane scale between them. */
  const fits = new SvelteMap<string, number>();
  /** Stream names whose EEG traces and swatches are drawn in one gray. */
  const grayscales = new SvelteMap<string, boolean>();
  /**
   * Marker streams that have sent key events. They keep their keyboard when
   * Clear empties their markers.
   */
  const keyboards = new Set<string>();
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import ContrastIcon from "@lucide/svelte/icons/contrast";
  import LayersIcon from "@lucide/svelte/icons/layers";
  import ListChecksIcon from "@lucide/svelte/icons/list-checks";
  import MinusIcon from "@lucide/svelte/icons/minus";
  import PlayIcon from "@lucide/svelte/icons/play";
  import PlusIcon from "@lucide/svelte/icons/plus";
  import SquareXIcon from "@lucide/svelte/icons/square-x";

  import KeyboardView from "$lib/components/keyboard-view.svelte";
  import { hasKeyEvents } from "$lib/components/keyboard-view-data";
  import StreamIcon from "$lib/components/stream-icon.svelte";
  import { Button } from "$lib/components/ui/button/index.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import UplotChart from "$lib/components/uplot-chart.svelte";
  import {
    buildChannelReadings,
    buildMarkerEvents,
    buildStreamChartView,
    measureRate,
    type ChannelReading,
    type StreamChartView,
  } from "$lib/components/stream-panel-data";
  import type { StreamData } from "$lib/protocol";
  import { channelVisibility } from "$lib/stores/channel-visibility";
  import {
    EEG_HIGH_PASS_HZ,
    WINDOW_SECONDS,
    type StreamHistory,
    type StreamMarker,
  } from "$lib/stores/streams";
  import type { StreamCategory } from "$lib/stream-classification";

  /**
   * Props accepted by the stream panel.
   *
   * @property name - Stream name; it keys channel visibility and display choices.
   * @property history - Retained history, read again whenever `revision` changes.
   * @property revision - Pass a new value whenever the history changes in place.
   * @property metadata - The stream's latest batch, for its type and units.
   * @property compact - Renders the denser overview card without readings.
   */
  type Props = {
    name: string;
    history: StreamHistory;
    revision: number;
    metadata?: Pick<StreamData, "stream_type" | "channel_units">;
    compact?: boolean;
  };

  /** Stacked EEG amplitude bounds; each button press doubles or halves it. */
  const MIN_GAIN = 1 / 16;
  const MAX_GAIN = 64;

  let { name, history, revision, metadata, compact = false }: Props = $props();
  const visibility = $derived($channelVisibility[name]);
  let readings = $state.raw<ChannelReading[]>([]);
  let events = $state.raw<StreamMarker[]>([]);
  let chartView = $state.raw<StreamChartView | undefined>();
  let category = $state<StreamCategory>("numeric");
  let rate = $state<number | undefined>();
  let declaredRate = $state(0);
  let isHighPassed = $state(false);
  let isKeyboard = $state(false);
  const isMarker = $derived(category === "marker");
  const isEeg = $derived(category === "eeg");
  const visibleCount = $derived(
    readings.filter((reading) => reading.visible).length,
  );
  // Many-channel EEG starts stacked until the user picks a mode for the stream.
  const mode = $derived.by(() => {
    void revision;
    return (
      modes.get(name) ??
      (history.category === "eeg" && history.channel_labels.length > 8
        ? "stacked"
        : "overlaid")
    );
  });
  const gain = $derived(gains.get(name) ?? 1);
  const fit = $derived(fits.get(name) ?? 0);
  const grayscale = $derived(grayscales.get(name) ?? false);
  let chart = $state<{ resumeLive(): void } | undefined>();
  let isLive = $state(true);
  // Separate derived props stop data-only revisions invalidating chart options.
  const chartOptions = $derived(chartView?.options);
  const chartData = $derived(chartView?.data);
  const chartMetadata = $derived(chartView?.metadata);
  const chartInspection = $derived(chartView?.inspection);
  // Two significant digits keep the auto-scaled spacing readable as it adapts.
  const laneSpacing = $derived(
    chartMetadata?.laneSpacing
      ? String(Number(chartMetadata.laneSpacing.toPrecision(2)))
      : undefined,
  );
  // A unit is shown only when every visible channel declares the same one.
  const laneUnit = $derived.by(() => {
    const units = readings
      .filter((reading) => reading.visible)
      .map((reading) => knownUnit(reading.unit));
    return units[0] && units.every((unit) => unit === units[0])
      ? units[0]
      : undefined;
  });
  const description = $derived.by(() => {
    const parts = metadata?.stream_type ? [metadata.stream_type] : [];
    parts.push(
      `${readings.length} ${readings.length === 1 ? "channel" : "channels"}`,
    );
    if (rate !== undefined) parts.push(`${formatRate(rate)} Hz`);
    return parts.join(" · ");
  });

  /**
   * Treats the backend's placeholder for an undeclared unit as no unit.
   *
   * @param unit - A channel's declared unit, if any.
   * @returns The unit, or undefined when it is missing or `unknown`.
   */
  function knownUnit(unit: string | undefined): string | undefined {
    return unit && unit !== "unknown" ? unit : undefined;
  }

  /**
   * Names a channel for display, numbering channels with blank labels.
   *
   * @param reading - The channel's projected reading.
   * @returns Its label, or `Channel N` when the label is blank.
   */
  function channelName(reading: ChannelReading): string {
    return reading.label.trim() || `Channel ${reading.channelIndex + 1}`;
  }

  /**
   * Describes a channel in full, for its toggle's accessible name and tooltip.
   *
   * @param reading - The channel's projected reading.
   * @returns `Channel N`, then its label and unit when declared, such as
   *   `Channel 3: Fp1 (µV)`; the number tells duplicate labels apart.
   */
  function channelTitle(reading: ChannelReading): string {
    const label = reading.label.trim() ? `: ${reading.label}` : "";
    const unit = knownUnit(reading.unit);
    return `Channel ${reading.channelIndex + 1}${label}${unit ? ` (${unit})` : ""}`;
  }

  /**
   * Formats a sampling rate, keeping a decimal for slow streams.
   *
   * @param hz - A positive rate in Hz.
   * @returns Whole hertz from 10 Hz, otherwise two significant digits.
   */
  function formatRate(hz: number): string {
    return hz >= 10 ? hz.toFixed(0) : String(Number(hz.toPrecision(2)));
  }

  /**
   * Formats a latest reading for the readings grid.
   *
   * @param value - The channel's latest value; null when missing or not finite.
   * @returns The value, with fewer decimals for large magnitudes.
   */
  function formatValue(value: ChannelReading["value"]): string {
    if (typeof value !== "number") return value ?? "—";
    return Math.abs(value) >= 100 ? value.toFixed(1) : value.toFixed(2);
  }

  /** Stores a per-stream amplitude multiplier within the supported bounds. */
  function setGain(next: number): void {
    gains.set(name, Math.min(MAX_GAIN, Math.max(MIN_GAIN, next)));
  }

  /** Returns to ×1 and refits the lane scale to the current signals. */
  function resetScale(): void {
    setGain(1);
    fits.set(name, fit + 1);
  }

  $effect.pre(() => {
    void revision;
    const currentName = name;
    const currentHistory = history;
    untrack(() => {
      // The token catches intermediate layouts missed while another stream is selected.
      channelVisibility.syncLayout(
        currentName,
        currentHistory.channel_labels,
        currentHistory.layoutGeneration,
      );
    });
  });

  $effect(() => {
    void revision;
    const currentName = name;
    const currentHistory = history;
    const currentMetadata = metadata;
    const selection = visibility;
    const currentMode = mode;
    const currentGain = gain;
    const currentFit = fit;
    const isCompact = compact;
    const isGrayscale = grayscale;

    // Neither raw history buffers nor previous chart options become dependencies.
    untrack(() => {
      readings = buildChannelReadings(
        currentHistory,
        selection,
        currentMetadata,
        isGrayscale,
      );
      events = buildMarkerEvents(currentHistory, selection);
      chartView = buildStreamChartView(
        currentName,
        currentHistory,
        selection,
        chartView,
        {
          mode: currentMode,
          gain: currentGain,
          fit: currentFit,
          compact: isCompact,
          grayscale: isGrayscale,
        },
      );
      category = currentHistory.category;
      rate = measureRate(currentHistory);
      declaredRate = currentHistory.nominalSrate ?? 0;
      isHighPassed = currentHistory.highPassed !== undefined;
      const markerStream = currentHistory.category === "marker";
      if (
        markerStream &&
        !keyboards.has(currentName) &&
        hasKeyEvents(currentHistory.markers)
      ) {
        keyboards.add(currentName);
      }
      isKeyboard = markerStream && keyboards.has(currentName);
    });
  });
</script>

<Card.Root class="min-w-0" size={compact ? "sm" : "default"}>
  <Card.Header>
    <div class="flex min-w-0 items-start justify-between gap-4">
      <div class="flex min-w-0 items-center gap-3">
        <div class="stream-icon" class:eeg={isEeg} aria-hidden="true">
          <StreamIcon {category} streamType={metadata?.stream_type} />
        </div>
        <div class="min-w-0">
          <Card.Title class="truncate" title={name}>{name}</Card.Title>
          <Card.Description
            class="truncate"
            title={rate === undefined
              ? undefined
              : `Rate measured over the last ${WINDOW_SECONDS} s${declaredRate > 0 ? `; ${formatRate(declaredRate)} Hz declared` : ""}`}
          >
            {description}
          </Card.Description>
        </div>
      </div>
      <div class="flex shrink-0 flex-wrap items-center justify-end gap-2">
        {#if isEeg && readings.length > 0}
          {#if mode === "stacked"}
            <div
              class="flex items-center gap-0.5"
              role="group"
              aria-label="Stacked amplitude"
            >
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Decrease amplitude"
                title="Decrease amplitude"
                disabled={gain <= MIN_GAIN}
                onclick={() => setGain(gain / 2)}
              >
                <MinusIcon />
              </Button>
              <span class="gain">
                ×{gain >= 1 ? gain : `1/${Math.round(1 / gain)}`}
              </span>
              <Button
                variant="ghost"
                size="icon-xs"
                aria-label="Increase amplitude"
                title="Increase amplitude"
                disabled={gain >= MAX_GAIN}
                onclick={() => setGain(gain * 2)}
              >
                <PlusIcon />
              </Button>
              <Button
                variant="ghost"
                size="xs"
                title="Return to ×1 and refit the scale to the current signals"
                onclick={resetScale}
              >
                Reset
              </Button>
            </div>
          {/if}
          <Button
            variant={mode === "stacked" ? "secondary" : "ghost"}
            size="icon-xs"
            aria-pressed={mode === "stacked"}
            aria-label="Stacked channel view"
            title="Stacked channel view"
            onclick={() =>
              modes.set(name, mode === "stacked" ? "overlaid" : "stacked")}
          >
            <LayersIcon />
          </Button>
          <Button
            variant={grayscale ? "secondary" : "ghost"}
            size="icon-xs"
            aria-pressed={grayscale}
            aria-label="Grayscale traces"
            title="Grayscale traces"
            onclick={() => grayscales.set(name, !grayscale)}
          >
            <ContrastIcon />
          </Button>
        {/if}
        {#if !isLive && chart}
          <Button
            variant="outline"
            size="xs"
            onclick={() => chart?.resumeLive()}
          >
            <PlayIcon />
            Resume live
          </Button>
        {:else}
          <span class="live-pill"><span class="dot"></span> Live</span>
        {/if}
      </div>
    </div>
  </Card.Header>

  <Card.Content>
    {#if readings.length === 0}
      <div class="empty-state">No channels available.</div>
    {:else if isKeyboard}
      <KeyboardView markers={history.markers} {revision} {compact} />
    {:else if isMarker}
      <section aria-label="Marker events" class="marker-list" class:compact>
        {#if visibleCount === 0}
          <div class="empty-state">
            All channels hidden. Show a channel to resume.
          </div>
        {:else if events.length === 0}
          <div class="empty-state">No marker events for visible channels.</div>
        {:else}
          <ol>
            {#each events as event}
              <li class="marker-row">
                <span
                  class="marker-dot"
                  style:background-color={readings[event.channelIndex]?.color}
                ></span>
                <strong class="truncate" title={String(event.value)}>
                  {event.value}
                </strong>
                {#if readings.length > 1}
                  <span class="marker-channel truncate">
                    {channelName(readings[event.channelIndex])}
                  </span>
                {/if}
                <time title="LSL timestamp">{event.timestamp.toFixed(3)} s</time
                >
              </li>
            {/each}
          </ol>
        {/if}
      </section>
    {:else}
      <div class="chart-shell" class:compact>
        {#if visibleCount === 0}
          <div class="empty-state">
            All channels hidden. Show a channel to resume.
          </div>
        {:else if chartOptions && chartData && chartData.length > 1}
          <UplotChart
            bind:this={chart}
            data={chartData}
            options={chartOptions}
            metadata={chartMetadata}
            inspection={chartInspection}
            onLiveChange={(live) => (isLive = live)}
          />
        {/if}
      </div>
      {#if laneSpacing}
        <p class="chart-caption">
          ≈ {laneSpacing}{laneUnit ? ` ${laneUnit}` : ""} between channels{isHighPassed
            ? ` · ${EEG_HIGH_PASS_HZ} Hz high-pass`
            : ""}
        </p>
      {/if}

      {#if !compact}
        <section aria-label="Latest readings">
          <dl class="reading-grid">
            {#each readings as reading (reading.channelIndex)}
              <div class="reading" class:muted={!reading.visible}>
                <dt class="truncate">{channelName(reading)}</dt>
                <dd>
                  <strong>{formatValue(reading.value)}</strong>
                  {#if knownUnit(reading.unit)}
                    <small class="truncate">{reading.unit}</small>
                  {/if}
                </dd>
              </div>
            {/each}
          </dl>
        </section>
      {/if}
    {/if}

    {#if !isKeyboard && (readings.length > 1 || (readings.length === 1 && !isMarker))}
      <div class="channel-toolbar">
        <div>
          <strong>Channels</strong>
          <span>{visibleCount} of {readings.length} visible</span>
        </div>
        <div class="flex gap-1">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Show all channels"
            title="Show all channels"
            onclick={() => channelVisibility.setAllVisible(name, true)}
          >
            <ListChecksIcon />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Hide all channels"
            title="Hide all channels"
            onclick={() => channelVisibility.setAllVisible(name, false)}
          >
            <SquareXIcon />
          </Button>
        </div>
      </div>

      <div class="channel-grid" class:compact>
        {#each readings as reading (reading.channelIndex)}
          <label class:active={reading.visible} title={channelTitle(reading)}>
            <input
              type="checkbox"
              aria-label={channelTitle(reading)}
              checked={reading.visible}
              onchange={(event) =>
                channelVisibility.setVisible(
                  name,
                  reading.channelIndex,
                  event.currentTarget.checked,
                )}
            />
            <span class="swatch" style:--channel-color={reading.color}></span>
            <span class="channel-text">
              <span class="truncate">{channelName(reading)}</span>
              {#if knownUnit(reading.unit)}
                <small>{reading.unit}</small>
              {/if}
            </span>
          </label>
        {/each}
      </div>
    {/if}
  </Card.Content>
</Card.Root>

<style>
  .stream-icon {
    display: grid;
    width: 2.4rem;
    height: 2.4rem;
    flex: 0 0 auto;
    place-items: center;
    border: 1px solid color-mix(in oklab, var(--primary) 25%, transparent);
    border-radius: 8px;
    background: color-mix(in oklab, var(--primary) 10%, var(--card));
    color: var(--primary);
  }

  .stream-icon :global(svg) {
    width: 1.1rem;
    height: 1.1rem;
  }

  .stream-icon.eeg {
    border-color: color-mix(
      in oklab,
      var(--secondary-foreground) 30%,
      transparent
    );
    background: color-mix(in oklab, var(--secondary) 60%, var(--card));
    color: var(--secondary-foreground);
  }

  .gain {
    min-width: 2.5rem;
    color: var(--foreground);
    font-family: var(--font-mono);
    font-size: 0.72rem;
    font-variant-numeric: tabular-nums;
    text-align: center;
  }

  .live-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    color: color-mix(in oklab, var(--chart-3) 80%, black);
    font-size: 0.7rem;
    font-weight: 700;
    letter-spacing: 0.05em;
    text-transform: uppercase;
  }

  .live-pill .dot {
    width: 0.45rem;
    height: 0.45rem;
    border-radius: 50%;
    background: var(--chart-3);
    box-shadow: 0 0 0 4px color-mix(in oklab, var(--chart-3) 18%, transparent);
  }

  /* Stacked EEG grows a lane per channel. A full-size card shows every lane and
     the page scrolls; the overview caps a tall chart and scrolls it in the
     shell, so the other streams stay in view. */
  .chart-shell {
    overflow-x: hidden;
    overflow-y: auto;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: color-mix(in oklab, var(--muted) 45%, var(--card));
  }

  .chart-shell.compact {
    max-height: 75vh;
  }

  .chart-caption {
    margin-top: 0.45rem;
    color: var(--muted-foreground);
    font-size: 0.7rem;
  }

  .empty-state {
    display: grid;
    min-height: 10rem;
    place-items: center;
    padding: 2rem 1rem;
    color: var(--muted-foreground);
    font-size: 0.85rem;
    text-align: center;
  }

  .reading-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
    margin-top: 1rem;
    overflow: hidden;
    border: 1px solid var(--border);
    border-radius: 10px;
  }

  /* Cells draw their right and bottom rules 1px past their track, where the
     grid clips the outer ones, so a short last row leaves no filled gap. */
  .reading {
    display: grid;
    gap: 0.15rem;
    min-width: 0;
    margin: 0 -1px -1px 0;
    padding: 0.65rem 0.8rem;
    border-right: 1px solid var(--border);
    border-bottom: 1px solid var(--border);
  }

  .reading dt {
    color: var(--muted-foreground);
    font-size: 0.7rem;
  }

  .reading dd {
    display: flex;
    min-width: 0;
    align-items: baseline;
    gap: 0.3rem;
  }

  .reading strong {
    color: var(--foreground);
    font-size: 0.9rem;
    font-variant-numeric: tabular-nums;
  }

  .reading small {
    color: var(--muted-foreground);
    font-size: 0.68rem;
  }

  .reading.muted {
    opacity: 0.45;
  }

  .channel-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-top: 1rem;
    padding-top: 0.85rem;
    border-top: 1px solid var(--border);
  }

  .channel-toolbar > div:first-child {
    display: grid;
    gap: 0.1rem;
  }

  .channel-toolbar strong {
    color: var(--foreground);
    font-size: 0.78rem;
  }

  .channel-toolbar span {
    color: var(--muted-foreground);
    font-size: 0.7rem;
  }

  .channel-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(146px, 1fr));
    gap: 0.3rem;
    max-height: 14rem;
    margin-top: 0.6rem;
    overflow-y: auto;
  }

  .channel-grid.compact {
    max-height: 7.5rem;
  }

  .channel-grid label {
    display: grid;
    grid-template-columns: auto auto minmax(0, 1fr);
    align-items: center;
    gap: 0.42rem;
    min-width: 0;
    padding: 0.4rem 0.5rem;
    border: 1px solid transparent;
    border-radius: 7px;
    color: var(--muted-foreground);
    cursor: pointer;
    font-size: 0.75rem;
  }

  .channel-grid label:hover {
    background: color-mix(in oklab, var(--accent) 45%, transparent);
  }

  .channel-grid label.active {
    border-color: var(--border);
    background: color-mix(in oklab, var(--muted) 55%, transparent);
    color: var(--foreground);
  }

  .channel-grid input {
    width: 0.85rem;
    height: 0.85rem;
    accent-color: var(--primary);
  }

  /* A unit that does not fit beside the whole name wraps onto a second line,
     which is clipped; a name too long on its own truncates. */
  .channel-text {
    display: flex;
    min-width: 0;
    height: 1rem;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    column-gap: 0.42rem;
    overflow: hidden;
    line-height: 1rem;
  }

  .channel-text small {
    color: var(--muted-foreground);
    font-size: 0.65rem;
  }

  .swatch {
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 2px;
    background: var(--channel-color);
    opacity: 0.3;
  }

  label.active .swatch {
    opacity: 1;
  }

  /* Newest events first; older retained events scroll. */
  .marker-list {
    max-height: 26rem;
    overflow-y: auto;
    border: 1px solid var(--border);
    border-radius: 10px;
  }

  .marker-list.compact {
    max-height: 13rem;
  }

  .marker-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    align-items: center;
    gap: 0.65rem;
    padding: 0.65rem 0.8rem;
    border-bottom: 1px solid var(--border);
    background: var(--card);
  }

  .marker-row:last-child {
    border-bottom: 0;
  }

  .marker-row strong {
    color: var(--foreground);
    font-size: 0.78rem;
  }

  .marker-channel {
    max-width: 8rem;
    color: var(--muted-foreground);
    font-size: 0.7rem;
  }

  .marker-row time {
    grid-column: 4;
    color: var(--muted-foreground);
    font-size: 0.68rem;
    font-variant-numeric: tabular-nums;
  }

  .marker-dot {
    width: 0.45rem;
    height: 0.45rem;
    border-radius: 50%;
  }

  @media (max-width: 640px) {
    .channel-grid {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
</style>
