<!--
@component
Icon for a kind of stream, shared by the sidebar and the stream cards.

EEG, marker, gaze, physiological, and other numeric streams each get an icon;
a stream that has not sent data yet, so has no category, gets a dashed circle.
-->
<script lang="ts">
  import ActivityIcon from "@lucide/svelte/icons/activity";
  import CircleDashedIcon from "@lucide/svelte/icons/circle-dashed";
  import EyeIcon from "@lucide/svelte/icons/eye";
  import HeartPulseIcon from "@lucide/svelte/icons/heart-pulse";
  import RadioIcon from "@lucide/svelte/icons/radio";
  import TagIcon from "@lucide/svelte/icons/tag";

  import type { StreamCategory } from "$lib/stream-classification";

  /**
   * Props accepted by the stream icon.
   *
   * @property category - The stream's category; omitted while it has no data.
   * @property streamType - The source's LSL content type, such as `Gaze`; LSL
   *   permits any label, so unrecognized types get the generic stream icon.
   */
  type Props = {
    category?: StreamCategory;
    streamType?: string;
  };

  let { category, streamType = "" }: Props = $props();
  const type = $derived(streamType.toLowerCase());
</script>

{#if category === undefined}
  <CircleDashedIcon />
{:else if category === "eeg"}
  <ActivityIcon />
{:else if category === "marker"}
  <TagIcon />
{:else if type.includes("gaze") || type.includes("eye")}
  <EyeIcon />
{:else if type.includes("physio")}
  <HeartPulseIcon />
{:else}
  <RadioIcon />
{/if}
