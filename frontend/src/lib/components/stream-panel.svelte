<!-- @component Selected stream controls, numeric readings/chart, or marker events. -->
<script lang="ts">
  import { untrack } from "svelte";

  import { Button } from "$lib/components/ui/button/index.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import UplotChart from "$lib/components/uplot-chart.svelte";
  import {
    buildChannelReadings,
    buildMarkerEvents,
    buildStreamChartView,
    type ChannelReading,
    type StreamChartView,
  } from "$lib/components/stream-panel-data";
  import type { StreamData } from "$lib/protocol";
  import { channelVisibility } from "$lib/stores/channel-visibility";
  import type { StreamHistory, StreamMarker } from "$lib/stores/streams";

  /** Pass a new revision whenever the plain retained history changes in place. */
  type Props = {
    name: string;
    history: StreamHistory;
    revision: number;
    metadata?: Pick<StreamData, "channel_units">;
  };

  let { name, history, revision, metadata }: Props = $props();
  const visibility = $derived($channelVisibility[name]);
  let readings = $state.raw<ChannelReading[]>([]);
  let events = $state.raw<StreamMarker[]>([]);
  let chartView = $state.raw<StreamChartView | undefined>();
  let isMarker = $state(false);
  // Separate derived props stop data-only revisions invalidating chart options.
  const chartOptions = $derived(chartView?.options);
  const chartData = $derived(chartView?.data);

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

    // Neither raw history buffers nor previous chart options become dependencies.
    untrack(() => {
      readings = buildChannelReadings(
        currentHistory,
        selection,
        currentMetadata,
      );
      events = buildMarkerEvents(currentHistory, selection);
      chartView = buildStreamChartView(
        currentName,
        currentHistory,
        selection,
        chartView,
      );
      isMarker = currentHistory.category === "marker";
    });
  });
</script>

<Card.Root class="w-full min-w-0">
  <Card.Header>
    <Card.Title class="break-words">{name}</Card.Title>
    <Card.Description>
      {isMarker ? "Marker events" : "Live stream and latest readings"}
    </Card.Description>
  </Card.Header>
  <Card.Content class="flex min-w-0 flex-col gap-6">
    {#if readings.length === 0}
      <p class="text-sm text-muted-foreground">No channels available.</p>
    {:else}
      <fieldset class="min-w-0">
        <legend class="mb-2 text-sm font-medium">Channels</legend>
        <div class="mb-3 flex flex-wrap gap-2">
          <Button
            size="sm"
            variant="outline"
            onclick={() => channelVisibility.setAllVisible(name, true)}
          >
            Show All
          </Button>
          <Button
            size="sm"
            variant="outline"
            onclick={() => channelVisibility.setAllVisible(name, false)}
          >
            Hide All
          </Button>
        </div>
        <div class="flex flex-wrap gap-x-4 gap-y-2">
          {#each readings as reading (reading.channelIndex)}
            <label class="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={reading.visible}
                onchange={(event) =>
                  channelVisibility.setVisible(
                    name,
                    reading.channelIndex,
                    event.currentTarget.checked,
                  )}
              />
              <span
                aria-hidden="true"
                class="size-3 shrink-0 rounded-sm"
                style:background-color={reading.color}
              ></span>
              <span
                >Channel {reading.channelIndex + 1}{reading.label.trim()
                  ? `: ${reading.label}`
                  : ""}</span
              >
              {#if reading.unit}
                <span class="text-muted-foreground">({reading.unit})</span>
              {/if}
            </label>
          {/each}
        </div>
      </fieldset>

      {#if !readings.some((reading) => reading.visible)}
        <p class="text-sm text-muted-foreground">
          All channels hidden. Show a channel to resume.
        </p>
      {:else if isMarker}
        <section aria-label="Marker events" class="min-w-0">
          {#if events.length === 0}
            <p class="text-sm text-muted-foreground">
              No marker events for visible channels.
            </p>
          {:else}
            <ol class="max-h-96 space-y-2 overflow-auto text-sm">
              {#each events as event}
                <li
                  class="flex flex-wrap gap-x-4 gap-y-1 rounded-md border p-3"
                >
                  <span class="font-medium"
                    >{readings[event.channelIndex].label}</span
                  >
                  <span class="min-w-0 break-words">{event.value}</span>
                  <span class="font-mono text-muted-foreground tabular-nums"
                    >LSL timestamp: {event.timestamp} s</span
                  >
                </li>
              {/each}
            </ol>
          {/if}
        </section>
      {:else if chartOptions && chartData && chartData.length > 1}
        <div class="min-w-0 overflow-x-auto">
          <UplotChart data={chartData} options={chartOptions} />
        </div>
      {/if}

      {#if !isMarker}
        <section aria-label="Latest readings" class="min-w-0">
          <h3 class="mb-2 text-sm font-medium">Latest readings</h3>
          <dl
            class="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2 lg:grid-cols-3"
          >
            {#each readings as reading (reading.channelIndex)}
              <div
                class="flex min-w-0 justify-between gap-3 rounded-md border p-3"
                class:opacity-50={!reading.visible}
              >
                <dt class="min-w-0 break-words">{reading.label}</dt>
                <dd class="font-mono tabular-nums">
                  {typeof reading.value === "number"
                    ? reading.value.toFixed(3)
                    : (reading.value ?? "—")}
                  {#if reading.unit}<span class="text-muted-foreground"
                      >{reading.unit}</span
                    >{/if}
                </dd>
              </div>
            {/each}
          </dl>
        </section>
      {/if}
    {/if}
  </Card.Content>
</Card.Root>
