<!--
@component
Keyboard for a marker stream of key presses and releases, such as keylog-lsl's
`KeyboardEvents`.

A key stays green while held and flashes on every press, so a tap whose
release arrives in the same data frame still shows. Held keys come from the
retained markers, so Clear lets every key go. A key whose release never
arrives stays lit until it is pressed and released again, or until its press
leaves the retained markers. The caption names the held keys and the newest
key pressed as sent, such as `A` with shift or a key the layout lacks.
-->
<script lang="ts">
  import { untrack } from "svelte";

  import {
    describeKey,
    KEY_CAPS,
    KEYBOARD_HEIGHT,
    KEYBOARD_WIDTH,
    keyName,
    readKeyboard,
  } from "$lib/components/keyboard-view-data";
  import type { StreamMarker } from "$lib/stores/streams";

  /**
   * Props accepted by the keyboard view.
   *
   * @property markers - Retained markers in arrival order; read again whenever
   *   `revision` changes.
   * @property revision - Pass a new value whenever the markers change in place.
   * @property compact - Uses the overview card's smaller caption.
   */
  type Props = {
    markers: readonly StreamMarker[];
    revision: number;
    compact?: boolean;
  };

  /** Space between neighbouring keys, in key widths. */
  const KEY_GAP = 0.1;
  /** Key corner radius, in key widths. */
  const KEY_RADIUS = 0.12;

  let { markers, revision, compact = false }: Props = $props();
  let held = $state.raw<ReadonlySet<string>>(new Set());
  /** Presses per key since mount; each new one replays the key's flash. */
  let flashes = $state.raw<ReadonlyMap<string, number>>(new Map());
  let lastKey = $state<string | undefined>();
  const heldNames = $derived([...held].map(keyName).join(" + "));

  // Each key's newest press at the last update; not reactive. Undefined until
  // the first update, so presses retained before mount do not flash.
  let seenPresses: ReadonlyMap<string, StreamMarker> | undefined;

  /**
   * Sizes a key's label: characters large, words small enough to fit.
   *
   * @param label - The text printed on the key.
   * @returns The font size, in key widths.
   */
  function fontSize(label: string): number {
    return [...label].length === 1 ? 0.42 : 0.24;
  }

  $effect(() => {
    void revision;
    const currentMarkers = markers;
    untrack(() => {
      const state = readKeyboard(currentMarkers);
      if (seenPresses !== undefined) {
        let next: Map<string, number> | undefined;
        for (const [id, press] of state.presses) {
          if (seenPresses.get(id) === press) continue;
          next ??= new Map(flashes);
          next.set(id, (next.get(id) ?? 0) + 1);
        }
        if (next) flashes = next;
      }
      seenPresses = state.presses;
      held = state.held;
      lastKey = state.lastKey;
    });
  });
</script>

<figure class="keyboard" class:compact>
  <div class="shell">
    <svg
      viewBox="0 0 {KEYBOARD_WIDTH} {KEYBOARD_HEIGHT}"
      role="img"
      aria-label="Keyboard"
    >
      {#each KEY_CAPS as cap (cap.id)}
        {@const x = cap.x + KEY_GAP / 2}
        {@const y = cap.y + KEY_GAP / 2}
        {@const width = cap.width - KEY_GAP}
        {@const height = 1 - KEY_GAP}
        <g class="key" class:held={held.has(cap.id)} data-key={cap.id}>
          <title>{cap.name}</title>
          <rect class="cap" {x} {y} {width} {height} rx={KEY_RADIUS} />
          {#key flashes.get(cap.id)}
            {#if flashes.has(cap.id)}
              <rect class="flash" {x} {y} {width} {height} rx={KEY_RADIUS} />
            {/if}
          {/key}
          <text
            x={cap.x + cap.width / 2}
            y={cap.y + 0.5}
            font-size={fontSize(cap.label)}>{cap.label}</text
          >
        </g>
      {/each}
    </svg>
  </div>
  <figcaption>
    <span>{held.size > 0 ? `Held: ${heldNames}` : "No keys held"}</span>
    {#if lastKey !== undefined}
      <span>Last key: <kbd>{describeKey(lastKey)}</kbd></span>
    {/if}
  </figcaption>
</figure>

<style>
  .keyboard {
    display: grid;
    gap: 0.5rem;
    margin: 0;
  }

  .shell {
    padding: 0.75rem;
    border: 1px solid var(--border);
    border-radius: 10px;
    background: color-mix(in oklab, var(--muted) 45%, var(--card));
  }

  .compact .shell {
    padding: 0.5rem;
  }

  svg {
    display: block;
    width: 100%;
    max-width: 56rem;
    height: auto;
    margin: 0 auto;
  }

  /* A release fades its key out; a press lights it at once. */
  .cap {
    fill: var(--card);
    stroke: var(--border);
    stroke-width: 1px;
    transition:
      fill 0.2s ease-out,
      stroke 0.2s ease-out;
    vector-effect: non-scaling-stroke;
  }

  .key text {
    fill: var(--muted-foreground);
    dominant-baseline: central;
    pointer-events: none;
    text-anchor: middle;
    transition: fill 0.2s ease-out;
    user-select: none;
  }

  .held .cap {
    fill: var(--chart-3);
    stroke: color-mix(in oklab, var(--chart-3) 70%, black);
    transition: none;
  }

  .held text {
    fill: white;
    transition: none;
  }

  .flash {
    fill: var(--chart-3);
    animation: key-flash 0.4s ease-out forwards;
    pointer-events: none;
  }

  @keyframes key-flash {
    from {
      opacity: 0.9;
    }

    to {
      opacity: 0;
    }
  }

  /* Without motion, a flash still shows for its full time, then ends. */
  @media (prefers-reduced-motion: reduce) {
    .cap,
    .key text {
      transition: none;
    }

    .flash {
      animation-timing-function: steps(1, end);
    }
  }

  figcaption {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    gap: 0.25rem 1rem;
    color: var(--muted-foreground);
    font-size: 0.72rem;
  }

  .compact figcaption {
    font-size: 0.68rem;
  }

  kbd {
    color: var(--foreground);
    font-family: var(--font-mono);
  }
</style>
