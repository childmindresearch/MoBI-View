<!--
@component
Thin Svelte wrapper around a uPlot chart instance.

Builds the chart when mounted and rebuilds it (destroying the old instance)
whenever `options` is replaced. `data` changes are pushed into the existing
instance via `setData` without a rebuild, as a copy of each published revision
so later ingestion cannot change a displayed frame. Width tracks the container
(minimum 240px); height always comes from the current `options.height`.
Dragging inspects a range in one bounded snapshot, which later zooms reuse,
until `resumeLive()`, a double-click, a clear, or a rebuild.
-->
<script lang="ts">
  import { untrack } from "svelte";
  import uPlot, { type Options } from "uplot";
  import "uplot/dist/uPlot.min.css";

  import type {
    StreamChartInspection,
    StreamChartMetadata,
  } from "$lib/components/stream-panel-data";

  /**
   * Props accepted by the chart wrapper.
   *
   * @property data - Column-oriented data (`[xs, ys, ...]`); new outer array per revision.
   * @property options - uPlot configuration (size, scales, series, axes).
   * @property class - Optional CSS class applied to the container element.
   * @property onLiveChange - Reports initial/live-reset state and user zoom changes.
   * @property metadata - Immutable projection metadata paired with `data`.
   * @property inspection - Stable axis lifecycle paired with `options`.
   */
  type Props = {
    data: uPlot.AlignedData;
    options: Options;
    class?: string;
    onLiveChange?: (isLive: boolean) => void;
    metadata?: StreamChartMetadata;
    inspection?: StreamChartInspection;
  };

  /** Smallest width, in pixels, the chart is ever sized to. */
  const MIN_WIDTH = 240;

  let {
    data,
    options,
    class: className = "",
    onLiveChange,
    metadata,
    inspection,
  }: Props = $props();

  /** Container element the uPlot instance renders into. */
  let container: HTMLDivElement | undefined = $state();
  /** Active uPlot instance; deliberately non-reactive to avoid rebuild loops. */
  let chart: uPlot | undefined;
  /** Latest published window, independent of raw store mutations before publication. */
  type LiveWindow = {
    source: uPlot.AlignedData;
    data: uPlot.AlignedData;
    metadata: StreamChartMetadata | undefined;
    inspection: StreamChartInspection | undefined;
  };
  let liveWindow: LiveWindow | undefined;
  let appliedMetadata: StreamChartMetadata | undefined;
  let appliedInspection: StreamChartInspection | undefined;
  let inspectedRange: { min: number; max: number } | undefined;

  /** Preserve typed columns and null gaps while restoring map's lost tuple shape. */
  function copyColumns(source: uPlot.AlignedData): uPlot.AlignedData {
    return source.map((column) => column.slice()) as uPlot.AlignedData;
  }

  /** Retain only the newest revision, even while the chart shows an inspection. */
  function captureLiveWindow(): LiveWindow {
    if (
      !liveWindow ||
      liveWindow.source !== data ||
      liveWindow.metadata !== metadata ||
      liveWindow.inspection !== inspection
    ) {
      liveWindow = {
        source: data,
        data: copyColumns(data),
        metadata,
        inspection,
      };
    }
    return liveWindow;
  }

  /** Resume following the latest data window; safe before mount or after cleanup. */
  export function resumeLive(): void {
    if (!chart) return;
    const wasInspecting = inspectedRange !== undefined;
    inspectedRange = undefined;
    // Read props now if ahead of the effect; otherwise use the detached published
    // window, not raw columns that may already contain an unpublished batch.
    const live = captureLiveWindow();
    if (appliedInspection !== live.inspection) appliedInspection?.resume();
    live.inspection?.resume(live.metadata);
    appliedMetadata = live.metadata;
    appliedInspection = live.inspection;
    chart.setData(live.data);
    if (wasInspecting) onLiveChange?.(true);
  }

  /**
   * Clamps a measured container width to the chart minimum.
   *
   * @param width - Measured width in pixels.
   * @returns Width no smaller than `MIN_WIDTH`.
   */
  function clampWidth(width: number): number {
    return Math.max(MIN_WIDTH, Math.floor(width));
  }

  // Rebuild only when options or the container change; data is read untracked.
  $effect(() => {
    const opts = options;
    const target = container;
    if (!target) return;
    let active = true;
    let handlingMouseUp = false;

    // Zero width (not laid out yet) falls back to the configured width.
    const instance = untrack(() => {
      const live = captureLiveWindow();
      appliedMetadata = live.metadata;
      appliedInspection = live.inspection;
      live.inspection?.resume(live.metadata);
      inspectedRange = undefined;
      onLiveChange?.(true);
      return new uPlot(
        {
          ...opts,
          width: clampWidth(target.clientWidth || opts.width),
          cursor: {
            ...opts.cursor,
            bind: {
              ...opts.cursor?.bind,
              // dblclick is bound before init, unlike the per-drag mouseup.
              dblclick: (...args) => {
                const [self, target, handler] = args;
                args[2] = (event) => {
                  if (!active) return null;
                  const result = handler(event);
                  // A locked cursor returns before native reset records its event.
                  // Apply latest props after native autoscale, replacing its queued
                  // snapshot bounds without bypassing caller filters or cursor locks.
                  if (self.cursor.event === event) resumeLive();
                  return result;
                };
                const bind = opts.cursor?.bind?.dblclick;
                if (bind) return bind(...args);
                // Match uPlot's default primary-button, exact-target filter.
                return (event) =>
                  event.button === 0 && event.target === target
                    ? args[2](event)
                    : null;
              },
            },
          },
          hooks: {
            ...opts.hooks,
            init: [
              ...(opts.hooks?.init ?? []),
              (self) => {
                // Wrap the merged binding, retaining caller/default event filters.
                const bind = self.cursor.bind;
                const mouseup = bind?.mouseup;
                if (!bind || !mouseup) return;
                bind.mouseup = (...args) => {
                  const handler = args[2];
                  args[2] = (event) => {
                    handlingMouseUp = true;
                    try {
                      return handler(event);
                    } finally {
                      handlingMouseUp = false;
                    }
                  };
                  return mouseup(...args);
                };
              },
            ],
            setSelect: [
              ...(opts.hooks?.setSelect ?? []),
              (self) => {
                if (
                  !active ||
                  !handlingMouseUp ||
                  !self.cursor.drag?.x ||
                  !self.cursor.drag.setScale ||
                  !self.data[0].length
                )
                  return;
                const vertical = self.scales.x.ori === 1;
                const start = vertical ? self.select.top : self.select.left;
                const size = vertical ? self.select.height : self.select.width;
                if (size <= 0) return;
                const a = self.posToVal(start, "x");
                const b = self.posToVal(start + size, "x");
                if (!Number.isFinite(a) || !Number.isFinite(b) || a === b)
                  return;
                const wasLive = !inspectedRange;
                // setSelect is synchronous, before uPlot queues its scale commit.
                // Capture now so a data update in that same turn cannot reset zoom.
                inspectedRange = { min: Math.min(a, b), max: Math.max(a, b) };
                if (wasLive) {
                  if (appliedMetadata)
                    appliedInspection?.freeze(appliedMetadata);
                  const snapshot = copyColumns(self.data);
                  // Never autoscale here: native mouseup queues drag bounds next.
                  self.setData(snapshot, false);
                  onLiveChange?.(false);
                }
              },
            ],
          },
        },
        live.data,
        target,
      );
    });
    chart = instance;

    const observer = new ResizeObserver((entries) => {
      if (!active) return;
      const width = entries[entries.length - 1]?.contentRect.width ?? 0;
      instance.setSize({ width: clampWidth(width), height: opts.height });
    });
    observer.observe(target);

    return () => {
      active = false;
      observer.disconnect();
      instance.destroy();
      if (chart === instance) {
        appliedInspection?.resume();
        chart = undefined;
        liveWindow = undefined;
        appliedMetadata = undefined;
        appliedInspection = undefined;
        inspectedRange = undefined;
      }
    };
  });

  $effect(() => {
    void data;
    void metadata;
    void inspection;
    untrack(() => {
      if (!chart) return;
      const previous = liveWindow;
      const next = captureLiveWindow();
      if (next === previous) return;
      // Cache the newest coherent window for resume, but leave the inspection's
      // data and scales untouched, including uPlot's y autoscaling.
      if (inspectedRange && next.data[0].length) return;
      resumeLive();
    });
  });
</script>

<div bind:this={container} class={["w-full min-w-0", className]}></div>
