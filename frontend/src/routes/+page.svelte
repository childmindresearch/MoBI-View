<!--
@component
MoBI-View dashboard page.

Connects on mount. The sidebar lists streams with data by kind (EEG first),
then, dimmed, the inactive streams: those the server polls that have not sent
samples yet. An inactive stream joins the others when its first samples
arrive. The default overview shows every stream with data as a compact card;
selecting a stream shows it full size, or waits for its first samples.
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import ActivityIcon from "@lucide/svelte/icons/activity";
  import CircleDashedIcon from "@lucide/svelte/icons/circle-dashed";
  import LayoutGridIcon from "@lucide/svelte/icons/layout-grid";
  import RadioIcon from "@lucide/svelte/icons/radio";
  import RefreshCwIcon from "@lucide/svelte/icons/refresh-cw";
  import SearchIcon from "@lucide/svelte/icons/search";

  import StreamIcon from "$lib/components/stream-icon.svelte";
  import StreamPanel from "$lib/components/stream-panel.svelte";
  import { Button } from "$lib/components/ui/button/index.js";
  import * as Sidebar from "$lib/components/ui/sidebar/index.js";
  import type { StreamData } from "$lib/protocol";
  import {
    clearHistory,
    inactiveStreams,
    orderedStreams,
    revision,
    streamHistory,
    type StreamHistory,
  } from "$lib/stores/streams";
  import { websocketStore, type ConnectionStatus } from "$lib/stores/websocket";

  /** A stream with data, paired with its retained history. */
  type ActiveStream = { data: StreamData; history: StreamHistory };

  /** Footer wording for each connection state. */
  const STATUS_LABELS: Record<ConnectionStatus, string> = {
    idle: "Not connected",
    connecting: "Connecting…",
    open: "Connected",
    closed: "Disconnected",
    error: "Connection error",
  };

  const status = websocketStore;
  const discovering = websocketStore.discovering;

  /** The focused stream's name; undefined shows the overview. */
  let selectedName = $state<string | undefined>();
  // Set when a connection fails; retries pass through `connecting` until open.
  let offline = $state(false);

  // Histories are mutated in place, so pairs are rebuilt on every revision.
  const activeStreams = $derived.by((): ActiveStream[] => {
    void $revision;
    return $orderedStreams.flatMap((data) => {
      const history = streamHistory.get(data.stream_name);
      return history ? [{ data, history }] : [];
    });
  });
  const eegStreams = $derived(
    activeStreams.filter(({ history }) => history.category === "eeg"),
  );
  const otherStreams = $derived(
    activeStreams.filter(({ history }) => history.category !== "eeg"),
  );
  const selected = $derived(
    activeStreams.find(({ data }) => data.stream_name === selectedName),
  );
  const totalChannels = $derived(
    activeStreams.reduce(
      (sum, { history }) => sum + history.channel_labels.length,
      0,
    ),
  );
  const summary = $derived(
    [
      `${activeStreams.length} ${activeStreams.length === 1 ? "stream" : "streams"}`,
      `${totalChannels} ${totalChannels === 1 ? "channel" : "channels"}`,
      ...($inactiveStreams.length > 0
        ? [`${$inactiveStreams.length} inactive`]
        : []),
    ].join(" · "),
  );

  $effect(() => {
    if ($status === "open") offline = false;
    else if ($status === "closed" || $status === "error") offline = true;
  });

  onMount(() => {
    websocketStore.connect();
  });

  onDestroy(() => {
    websocketStore.disconnect();
  });
</script>

<svelte:head>
  <title>MoBI-View</title>
  <meta
    name="description"
    content="MoBI-View browser frontend for real-time LSL stream visualization"
  />
</svelte:head>

{#snippet streamItem(stream: ActiveStream)}
  <Sidebar.MenuItem>
    <Sidebar.MenuButton
      isActive={selectedName === stream.data.stream_name}
      aria-pressed={selectedName === stream.data.stream_name}
      onclick={() => (selectedName = stream.data.stream_name)}
    >
      <StreamIcon
        category={stream.history.category}
        streamType={stream.data.stream_type}
      />
      <span class="truncate">{stream.data.stream_name}</span>
    </Sidebar.MenuButton>
  </Sidebar.MenuItem>
{/snippet}

<Sidebar.Provider>
  <Sidebar.Root>
    <Sidebar.Header>
      <div class="brand">
        <span class="brand-mark"><ActivityIcon /></span>
        <span class="brand-text">
          <strong>MoBI-View</strong>
          <small>Real-time LSL</small>
        </span>
      </div>
    </Sidebar.Header>

    <Sidebar.Content>
      <Sidebar.Group>
        <Sidebar.GroupLabel>Dashboard</Sidebar.GroupLabel>
        <Sidebar.GroupContent>
          <Sidebar.Menu>
            <Sidebar.MenuItem>
              <Sidebar.MenuButton
                isActive={selectedName === undefined}
                aria-pressed={selectedName === undefined}
                onclick={() => (selectedName = undefined)}
              >
                <LayoutGridIcon />
                <span>All streams</span>
              </Sidebar.MenuButton>
            </Sidebar.MenuItem>
          </Sidebar.Menu>
        </Sidebar.GroupContent>
      </Sidebar.Group>

      {#if eegStreams.length > 0}
        <Sidebar.Group>
          <Sidebar.GroupLabel>EEG</Sidebar.GroupLabel>
          <Sidebar.GroupContent>
            <Sidebar.Menu>
              {#each eegStreams as stream (stream.data.stream_name)}
                {@render streamItem(stream)}
              {/each}
            </Sidebar.Menu>
          </Sidebar.GroupContent>
        </Sidebar.Group>
      {/if}

      {#if otherStreams.length > 0 || (activeStreams.length === 0 && $inactiveStreams.length === 0)}
        <Sidebar.Group>
          <Sidebar.GroupLabel>Streams</Sidebar.GroupLabel>
          <Sidebar.GroupContent>
            <Sidebar.Menu>
              {#each otherStreams as stream (stream.data.stream_name)}
                {@render streamItem(stream)}
              {:else}
                <p class="sidebar-empty">
                  No streams yet. Start your LSL sources, then run Discover.
                </p>
              {/each}
            </Sidebar.Menu>
          </Sidebar.GroupContent>
        </Sidebar.Group>
      {/if}

      {#if $inactiveStreams.length > 0}
        <Sidebar.Group aria-label="Inactive streams">
          <Sidebar.GroupLabel>Inactive</Sidebar.GroupLabel>
          <Sidebar.GroupContent>
            <Sidebar.Menu class="opacity-50">
              {#each $inactiveStreams as name (name)}
                <Sidebar.MenuItem>
                  <Sidebar.MenuButton
                    isActive={selectedName === name}
                    aria-pressed={selectedName === name}
                    title="No data received yet"
                    onclick={() => (selectedName = name)}
                  >
                    <StreamIcon />
                    <span class="truncate">{name}</span>
                  </Sidebar.MenuButton>
                </Sidebar.MenuItem>
              {/each}
            </Sidebar.Menu>
          </Sidebar.GroupContent>
        </Sidebar.Group>
      {/if}
    </Sidebar.Content>

    <Sidebar.Footer>
      <div class="conn" data-status={$status}>
        <span class="conn-dot"></span>
        <span>{STATUS_LABELS[$status]}</span>
      </div>
    </Sidebar.Footer>
  </Sidebar.Root>

  <Sidebar.Inset class="min-w-0">
    <div class="top">
      <header class="topbar">
        <div class="flex min-w-0 items-center gap-2">
          <Sidebar.Trigger />
          <div class="min-w-0">
            <h1 class="truncate">{selectedName ?? "All streams"}</h1>
            <p>{summary}</p>
          </div>
        </div>

        <div class="flex shrink-0 items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            title="Clear every stream's retained history"
            onclick={clearHistory}
          >
            <RefreshCwIcon />
            Clear
          </Button>
          <Button
            size="sm"
            disabled={$status !== "open" || $discovering}
            onclick={() => websocketStore.sendDiscover()}
          >
            <SearchIcon />
            {$discovering ? "Discovering…" : "Discover"}
          </Button>
        </div>
      </header>

      {#if offline}
        <div class="banner" role="status">
          <span>Lost connection to the MoBI-View server. Retrying…</span>
          <Button
            variant="outline"
            size="xs"
            onclick={() => websocketStore.reconnect()}
          >
            Reconnect
          </Button>
        </div>
      {/if}
    </div>

    <main class="content">
      {#if selected}
        <StreamPanel
          name={selected.data.stream_name}
          history={selected.history}
          revision={$revision}
          metadata={selected.data}
        />
      {:else if selectedName !== undefined}
        <div class="placeholder">
          <CircleDashedIcon />
          <h2>Waiting for data</h2>
          <p>
            <strong>{selectedName}</strong> has not sent samples yet. Its chart appears
            here when they arrive.
          </p>
        </div>
      {:else if activeStreams.length === 0}
        <div class="placeholder">
          <RadioIcon />
          {#if $inactiveStreams.length > 0}
            <h2>Waiting for data</h2>
            <p>
              The server found {$inactiveStreams.length}
              {$inactiveStreams.length === 1 ? "stream" : "streams"}, but none
              has sent samples yet.
            </p>
          {:else}
            <h2>No streams connected</h2>
            <p>
              Start your LSL outlets, then select <strong>Discover</strong> to pick
              them up without restarting the server.
            </p>
          {/if}
        </div>
      {:else}
        <div class="overview">
          {#each activeStreams as stream (stream.data.stream_name)}
            <div class:span-full={stream.history.category === "eeg"}>
              <StreamPanel
                compact
                name={stream.data.stream_name}
                history={stream.history}
                revision={$revision}
                metadata={stream.data}
              />
            </div>
          {/each}
        </div>
      {/if}
    </main>
  </Sidebar.Inset>
</Sidebar.Provider>

<style>
  .brand {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.35rem 0.4rem;
  }

  .brand-mark {
    display: grid;
    width: 2rem;
    height: 2rem;
    place-items: center;
    border-radius: 8px;
    background: var(--sidebar-primary);
    color: var(--sidebar-primary-foreground);
  }

  .brand-mark :global(svg) {
    width: 1rem;
    height: 1rem;
  }

  .brand-text {
    display: grid;
    line-height: 1.2;
  }

  .brand-text strong {
    font-size: 0.9rem;
  }

  .brand-text small {
    color: color-mix(in oklab, var(--sidebar-foreground) 65%, transparent);
    font-size: 0.68rem;
  }

  .sidebar-empty {
    padding: 0.3rem 0.55rem;
    color: color-mix(in oklab, var(--sidebar-foreground) 65%, transparent);
    font-size: 0.72rem;
    line-height: 1.45;
  }

  .conn {
    display: flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.4rem 0.55rem;
    font-size: 0.72rem;
    font-weight: 600;
  }

  .conn-dot {
    width: 0.5rem;
    height: 0.5rem;
    border-radius: 50%;
    background: var(--muted-foreground);
  }

  .conn[data-status="open"] .conn-dot {
    background: var(--chart-3);
    box-shadow: 0 0 0 3px color-mix(in oklab, var(--chart-3) 22%, transparent);
  }

  .conn[data-status="connecting"] .conn-dot {
    background: var(--chart-4);
  }

  .conn[data-status="closed"] .conn-dot,
  .conn[data-status="error"] .conn-dot {
    background: var(--destructive);
  }

  /* The top bar and any connection banner stay in view while content scrolls. */
  .top {
    position: sticky;
    z-index: 10;
    top: 0;
  }

  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.7rem 1.25rem;
    border-bottom: 1px solid var(--border);
    background: color-mix(in oklab, var(--background) 88%, transparent);
    backdrop-filter: blur(8px);
  }

  .topbar h1 {
    font-size: 0.95rem;
    font-weight: 650;
  }

  .topbar p {
    color: var(--muted-foreground);
    font-size: 0.72rem;
  }

  .banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 1rem;
    padding: 0.55rem 1.25rem;
    border-bottom: 1px solid var(--border);
    background: color-mix(in oklab, var(--destructive) 12%, var(--background));
    color: var(--destructive);
    font-size: 0.76rem;
  }

  .content {
    flex: 1;
    min-width: 0;
    padding: 1.25rem;
    background: color-mix(in oklab, var(--muted) 40%, var(--background));
  }

  .overview {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr));
    gap: 1.25rem;
    align-items: start;
  }

  .overview > div {
    min-width: 0;
  }

  .span-full {
    grid-column: 1 / -1;
  }

  .placeholder {
    display: grid;
    justify-items: center;
    max-width: 26rem;
    margin: 5rem auto;
    gap: 0.5rem;
    text-align: center;
  }

  .placeholder :global(svg) {
    width: 2rem;
    height: 2rem;
    color: var(--muted-foreground);
  }

  .placeholder h2 {
    font-size: 1rem;
    font-weight: 650;
  }

  .placeholder p {
    color: var(--muted-foreground);
    font-size: 0.82rem;
    line-height: 1.5;
  }
</style>
