<!--
@component
MoBI-View dashboard page.

Connects on mount and retains seen streams in the sidebar. Defaults to the first
display-sorted stream until the user selects one; shows one shared stream panel.
-->
<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import * as Sidebar from "$lib/components/ui/sidebar/index.js";
  import * as Card from "$lib/components/ui/card/index.js";
  import { Button } from "$lib/components/ui/button/index.js";
  import StreamPanel from "$lib/components/stream-panel.svelte";
  import { websocketStore } from "$lib/stores/websocket";
  import {
    discoveredStreams,
    orderedStreams,
    revision,
    streamHistory,
  } from "$lib/stores/streams";
  const status = websocketStore;

  // An explicit choice stays put even when an earlier-sorted stream arrives.
  let selectedName = $state<string | undefined>();
  const selectedStream = $derived(
    selectedName === undefined
      ? $orderedStreams[0]
      : $orderedStreams.find((stream) => stream.stream_name === selectedName),
  );
  // Derived values preserve plain history/column identity; revision tracks mutation.
  const selectedHistory = $derived.by(() => {
    void $revision;
    return selectedStream && streamHistory.get(selectedStream.stream_name);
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

<Sidebar.Provider>
  <Sidebar.Root>
    <Sidebar.Header>
      <span class="px-2 py-1 text-sm font-semibold">MoBI-View</span>
    </Sidebar.Header>
    <Sidebar.Content>
      <Sidebar.Group>
        <Sidebar.GroupLabel>Streams</Sidebar.GroupLabel>
        <Sidebar.GroupContent>
          <Sidebar.Menu>
            {#each $orderedStreams as stream (stream.stream_name)}
              <Sidebar.MenuItem>
                <Sidebar.MenuButton
                  isActive={selectedStream?.stream_name === stream.stream_name}
                  aria-pressed={selectedStream?.stream_name ===
                    stream.stream_name}
                  onclick={() => (selectedName = stream.stream_name)}
                  >{stream.stream_name}</Sidebar.MenuButton
                >
              </Sidebar.MenuItem>
            {:else}
              <span class="text-muted-foreground px-2 py-1 text-xs">
                No streams seen yet
              </span>
            {/each}
          </Sidebar.Menu>
        </Sidebar.GroupContent>
      </Sidebar.Group>
    </Sidebar.Content>
  </Sidebar.Root>

  <Sidebar.Inset class="min-w-0">
    <div class="flex min-w-0 flex-1 flex-col">
      <header
        class="flex items-center gap-2 border-b px-4 py-3 text-sm font-medium"
      >
        <Sidebar.Trigger />
        <span>Dashboard</span>

        <div class="ml-auto flex items-center gap-3">
          {#if $discoveredStreams.length > 0}
            <span class="text-xs text-muted-foreground">
              Discovered: {$discoveredStreams.join(", ")}
            </span>
          {/if}
          <span class="text-xs text-muted-foreground">{$status}</span>
          <Button
            size="sm"
            variant="outline"
            onclick={() => websocketStore.reconnect()}
          >
            Reconnect
          </Button>
          <Button size="sm" onclick={() => websocketStore.sendDiscover()}>
            Discover
          </Button>
        </div>
      </header>

      <div
        class="flex min-w-0 flex-col gap-6 bg-background p-6 text-foreground"
      >
        {#if selectedStream && selectedHistory}
          <StreamPanel
            name={selectedStream.stream_name}
            history={selectedHistory}
            revision={$revision}
            metadata={selectedStream}
          />
        {:else}
          <Card.Root
            class="min-h-[300px] w-full max-w-[760px] min-w-0 items-center justify-center text-base leading-relaxed"
          >
            <Card.Header class="w-full text-center">
              <Card.Title class="leading-relaxed break-words">
                No stream found.
              </Card.Title>
            </Card.Header>
          </Card.Root>
        {/if}
      </div>
    </div>
  </Sidebar.Inset>
</Sidebar.Provider>
