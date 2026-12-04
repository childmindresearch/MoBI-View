// @vitest-environment jsdom
/** Route integration through real stream/visibility stores and transport parsing. */
import { get, type Readable } from "svelte/store";
import type { AlignedData, Options } from "uplot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StreamData } from "$lib/protocol";

type FakeChart = {
  options: Options;
  data: AlignedData;
  setData: ReturnType<typeof vi.fn>;
  setSize: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

type FakeObserver = {
  observe: ReturnType<typeof vi.fn>;
  disconnect: ReturnType<typeof vi.fn>;
};

const charts = vi.hoisted((): FakeChart[] => []);
vi.mock("uplot/dist/uPlot.min.css", () => ({}));
vi.mock("uplot", () => ({
  default: vi.fn(function (
    this: FakeChart,
    options: Options,
    data: AlignedData,
  ) {
    Object.assign(this, {
      options,
      data,
      setData: vi.fn((next: AlignedData) => (this.data = next)),
      setSize: vi.fn(),
      destroy: vi.fn(),
    });
    charts.push(this);
  }),
}));

/** Only the network boundary is fake; reconnect and parsing remain production code. */
class MockWebSocket {
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  send(payload: string): void {
    this.sent.push(payload);
  }

  close = vi.fn(() => {
    this.readyState = 3;
  });

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  message(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
  }
}

let runtime: typeof import("svelte");
let streams: typeof import("$lib/stores/streams");
let visibility: typeof import("$lib/stores/channel-visibility");
let transport: typeof import("$lib/stores/websocket");
let component: ReturnType<typeof import("svelte").mount> | undefined;
let observers: FakeObserver[];
let subscriptions: ReturnType<typeof vi.fn>[];

/** Record real unsubscribe calls without replacing any store behavior. */
function trackSubscriptions<T>(store: Readable<T>): void {
  const subscribe = store.subscribe;
  vi.spyOn(store, "subscribe").mockImplementation((run, invalidate) => {
    const stop = vi.fn(subscribe(run, invalidate));
    subscriptions.push(stop);
    return stop;
  });
}

/** Valid sample-major wire data with distinct columns and optional overrides. */
function batch(name: string, patch: Partial<StreamData> = {}): StreamData {
  return {
    stream_name: name,
    channel_labels: ["Alpha", "Beta"],
    channel_units: ["µV", "mV"],
    samples: [[1.25, 2.5]],
    timestamps: [10],
    ...patch,
  };
}

function button(text: string): HTMLButtonElement {
  const found = [...document.querySelectorAll("button")].find(
    (item) => item.textContent?.trim() === text,
  );
  if (!found) throw new Error(`Missing ${text} button`);
  return found;
}

function click(text: string): void {
  button(text).click();
  runtime.flushSync();
}

function checkbox(label: string): HTMLInputElement {
  const input = [...document.querySelectorAll("label")]
    .find((item) => item.textContent?.includes(label))
    ?.querySelector("input");
  if (!(input instanceof HTMLInputElement))
    throw new Error(`Missing ${label} checkbox`);
  return input;
}

function toggle(label: string): void {
  checkbox(label).click();
  runtime.flushSync();
}

function receive(socket: MockWebSocket, ...data: StreamData[]): void {
  socket.message({ streams: data });
  runtime.flushSync();
}

/** The page must expose exactly one panel, never duplicate tabbed values. */
function expectSelected(name: string): void {
  expect(
    [...document.querySelectorAll('[data-slot="card-title"]')].map(
      (item) => item.textContent,
    ),
  ).toEqual([name]);
  expect(button(name).getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector('[role="tablist"]')).toBeNull();
}

beforeEach(async () => {
  // Fresh singleton modules give each session genuinely empty retained stores.
  vi.resetModules();
  charts.length = 0;
  observers = [];
  subscriptions = [];
  MockWebSocket.instances = [];
  vi.useFakeTimers();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("requestAnimationFrame", undefined);
  vi.stubGlobal(
    "matchMedia",
    vi.fn((media: string) => ({
      media,
      matches: false,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  vi.stubGlobal(
    "ResizeObserver",
    vi.fn(function (this: FakeObserver) {
      Object.assign(this, { observe: vi.fn(), disconnect: vi.fn() });
      observers.push(this);
    }),
  );
  runtime = await import("svelte");
  streams = await import("$lib/stores/streams");
  visibility = await import("$lib/stores/channel-visibility");
  transport = await import("$lib/stores/websocket");
  trackSubscriptions(streams.orderedStreams);
  trackSubscriptions(streams.revision);
  trackSubscriptions(streams.discoveredStreams);
  trackSubscriptions(visibility.channelVisibility);
  trackSubscriptions(transport.websocketStore);
  const { default: Page } = await import("./+page.svelte");
  component = runtime.mount(Page, { target: document.body });
  runtime.flushSync();
});

afterEach(async () => {
  if (component) await runtime.unmount(component);
  component = undefined;
  streams.stopStreamStores();
  transport.websocketStore.disconnect();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("selected-stream route", () => {
  it("keeps empty-state, connection and discovery controls without extra tabs or clear", () => {
    const socket = MockWebSocket.instances[0];
    expect(document.body.textContent).toContain("No stream found.");
    expect(document.body.textContent).toContain("No streams seen yet");
    expect(document.body.textContent).toContain("connecting");
    socket.open();
    runtime.flushSync();
    expect(document.body.textContent).toContain("open");
    click("Discover");
    expect(socket.sent).toEqual([JSON.stringify({ command: "discover" })]);
    socket.message({ type: "discover_result", streams: ["Found EEG"] });
    runtime.flushSync();
    expect(document.body.textContent).toContain("Discovered: Found EEG");
    expect(document.body.textContent).toContain("No stream found.");
    expect(document.querySelector('[role="tablist"]')).toBeNull();
    expect(
      [...document.querySelectorAll("button")].some(
        (item) => item.textContent?.trim() === "Clear",
      ),
    ).toBe(false);
  });

  it("defaults to the first sorted stream including markers until a user explicitly selects", () => {
    const socket = MockWebSocket.instances[0];
    receive(
      socket,
      batch("Z markers", {
        stream_type: "Markers",
        samples: [["start", "cue"]],
      }),
    );
    expectSelected("Z markers");
    expect(
      document.querySelector('[aria-label="Marker events"]')?.textContent,
    ).toContain("start");
    expect(charts).toHaveLength(0);
    receive(
      socket,
      batch("A markers", { stream_type: "Markers", samples: [["a", "b"]] }),
    );
    expectSelected("A markers");
    receive(socket, batch("Z numeric"));
    expectSelected("Z numeric");
    receive(socket, batch("A numeric"));
    expectSelected("A numeric");
    receive(socket, batch("Z EEG", { stream_type: "EEG" }));
    expectSelected("Z EEG");
    receive(socket, batch("B EEG", { stream_type: "EEG" }));
    expectSelected("B EEG");
    // Clicking the automatic selection is still an explicit selection.
    click("B EEG");
    receive(socket, batch("A EEG", { stream_type: "EEG" }));
    expectSelected("B EEG");
    expect(
      document.querySelectorAll('[data-slot="sidebar-menu-button"]'),
    ).toHaveLength(7);
  });

  it("preserves per-stream selections through real clearHistory, reconnect and new transport data", () => {
    const socket = MockWebSocket.instances[0];
    socket.open();
    receive(socket, batch("EEG", { stream_type: "EEG" }), batch("Numeric"));
    click("EEG");
    toggle("Alpha");
    expect(charts.at(-1)?.data[1]).toBe(
      streams.streamHistory.get("EEG")?.values[1],
    );
    click("Numeric");
    toggle("Beta");
    const numericChart = charts.at(-1)!;
    const numericOptions = numericChart.options;
    const numericHistory = streams.streamHistory.get("Numeric")!;
    expect(numericChart.data[0]).toBe(numericHistory.timestamps);
    expect(numericChart.data[1]).toBe(numericHistory.values[0]);

    streams.clearHistory();
    runtime.flushSync();
    expectSelected("Numeric");
    expect(streams.streamHistory.size).toBe(2);
    expect(numericChart.data).toEqual([[], []]);
    expect(charts.at(-1)).toBe(numericChart);
    expect(numericChart.options).toBe(numericOptions);
    expect(
      document.querySelector('[aria-label="Latest readings"]')?.textContent,
    ).toContain("1.250");
    expect(get(visibility.channelVisibility).Numeric?.visibleIndices).toEqual([
      0,
    ]);
    expect(get(visibility.channelVisibility).EEG?.visibleIndices).toEqual([1]);

    click("EEG");
    expect(checkbox("Alpha").checked).toBe(false);
    expect(checkbox("Beta").checked).toBe(true);
    click("Reconnect");
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.onmessage).toBeNull();
    expect(MockWebSocket.instances).toHaveLength(2);
    const fresh = MockWebSocket.instances[1];
    fresh.open();
    receive(
      fresh,
      batch("EEG", {
        stream_type: "EEG",
        samples: [[30, 40]],
        timestamps: [11],
      }),
      batch("Numeric", { samples: [[50, 60]], timestamps: [11] }),
      batch("Earlier EEG", { stream_type: "EEG" }),
    );
    expectSelected("EEG");
    expect(checkbox("Alpha").checked).toBe(false);
    expect(charts.at(-1)?.options.series.map((series) => series.label)).toEqual(
      ["EEG time (s)", "Beta"],
    );
    expect(charts.at(-1)?.data).toEqual([[11], [40]]);
    expect(charts.at(-1)?.data[1]).toBe(
      streams.streamHistory.get("EEG")?.values[1],
    );
    expect(
      document.querySelector('[aria-label="Latest readings"]')?.textContent,
    ).toContain("30.000");
    expect(
      document.querySelector('[aria-label="Latest readings"]')?.textContent,
    ).toContain("µV");
    click("Numeric");
    expectSelected("Numeric");
    expect(checkbox("Beta").checked).toBe(false);
    expect(charts.at(-1)?.data).toEqual([[11], [50]]);
    expect(get(visibility.channelVisibility).EEG?.visibleIndices).toEqual([1]);
  });

  it("resets a hidden stream after coalesced layout changes return to the original labels", () => {
    const frames = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
      const id = ++nextFrame;
      frames.set(id, callback);
      return id;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
    const publishFrame = () => {
      expect(frames.size).toBe(1);
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback(0));
      runtime.flushSync();
    };

    const socket = MockWebSocket.instances[0];
    receive(socket, batch("A"), batch("B"));
    publishFrame();
    click("A");
    toggle("Alpha");
    expect(get(visibility.channelVisibility).A?.visibleIndices).toEqual([1]);
    click("B");
    toggle("Beta");
    const revisionBefore = get(streams.revision);
    const bChart = charts.at(-1);

    receive(socket, batch("A", { channel_labels: ["Intermediate", "Beta"] }));
    receive(socket, batch("A", { samples: [[30, 40]], timestamps: [12] }));
    expect(get(streams.revision)).toBe(revisionBefore);
    expect(streams.streamHistory.get("A")?.channel_labels).toEqual([
      "Alpha",
      "Beta",
    ]);
    expect(get(visibility.channelVisibility).A?.visibleIndices).toEqual([1]);
    publishFrame();
    expect(get(streams.revision)).toBe(revisionBefore + 1);
    expectSelected("B");
    expect(charts.at(-1)).toBe(bChart);
    expect(checkbox("Beta").checked).toBe(false);

    click("A");
    expectSelected("A");
    expect(checkbox("Alpha").checked).toBe(true);
    expect(checkbox("Beta").checked).toBe(true);
    expect(get(visibility.channelVisibility).A?.visibleIndices).toEqual([0, 1]);
    expect(get(visibility.channelVisibility).B?.visibleIndices).toEqual([0]);
    expect(charts.at(-1)?.data).toEqual([[12], [30], [40]]);
    expect(charts.at(-1)?.data[1]).toBe(
      streams.streamHistory.get("A")?.values[0],
    );
    expect(charts.at(-1)?.data[2]).toBe(
      streams.streamHistory.get("A")?.values[1],
    );
    expect(frames.size).toBe(0);
  });

  it("shows a marker-only panel and preserves filtering after clear and reconnect", () => {
    const socket = MockWebSocket.instances[0];
    receive(
      socket,
      batch("Markers", {
        stream_type: "Markers",
        samples: [["visible", "hidden"]],
      }),
    );
    expectSelected("Markers");
    toggle("Beta");
    expect(
      document.querySelector('[aria-label="Marker events"]')?.textContent,
    ).toContain("visible");
    expect(
      document.querySelector('[aria-label="Marker events"]')?.textContent,
    ).not.toContain("hidden");
    streams.clearHistory();
    runtime.flushSync();
    expect(streams.streamHistory.get("Markers")?.markers).toEqual([]);
    expectSelected("Markers");
    expect(document.body.textContent).toContain(
      "No marker events for visible channels",
    );
    click("Reconnect");
    const fresh = MockWebSocket.instances[1];
    fresh.open();
    receive(
      fresh,
      batch("Markers", {
        stream_type: "Markers",
        samples: [["next visible", "next hidden"]],
        timestamps: [12],
      }),
    );
    expect(checkbox("Beta").checked).toBe(false);
    expect(
      document.querySelector('[aria-label="Marker events"]')?.textContent,
    ).toContain("next visible");
    expect(
      document.querySelector('[aria-label="Marker events"]')?.textContent,
    ).not.toContain("next hidden");
    expect(charts).toHaveLength(0);
    expect(document.querySelector('[aria-label="Latest readings"]')).toBeNull();
  });

  it("follows selected stream category/layout changes and disposes resources and pending retries", async () => {
    const socket = MockWebSocket.instances[0];
    receive(socket, batch("Changing"));
    click("Changing");
    toggle("Alpha");
    receive(
      socket,
      batch("Changing", {
        stream_type: "Markers",
        samples: [["event", "cue"]],
      }),
    );
    expectSelected("Changing");
    expect(
      document.querySelector('[aria-label="Marker events"]')?.textContent,
    ).toContain("cue");
    expect(checkbox("Alpha").checked).toBe(false);
    receive(
      socket,
      batch("Changing", {
        channel_labels: ["Only"],
        channel_units: ["V"],
        samples: [],
        timestamps: [],
      }),
    );
    expectSelected("Changing");
    expect(checkbox("Only").checked).toBe(true);
    expect(charts.at(-1)?.data).toEqual([[], []]);
    expect(
      document.querySelector('[aria-label="Latest readings"]')?.textContent,
    ).toContain("—");
    socket.onclose?.();
    runtime.flushSync();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await runtime.unmount(component!);
    component = undefined;
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.onmessage).toBeNull();
    expect(get(transport.websocketStore)).toBe("closed");
    expect(vi.getTimerCount()).toBe(0);
    expect(subscriptions.length).toBeGreaterThanOrEqual(5);
    subscriptions.forEach((stop) => expect(stop).toHaveBeenCalledOnce());
    charts.forEach((chart) => expect(chart.destroy).toHaveBeenCalledOnce());
    observers.forEach((observer) =>
      expect(observer.disconnect).toHaveBeenCalledOnce(),
    );
    vi.advanceTimersByTime(transport.RETRY_DELAY_MS * 2);
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(document.querySelector("input")).toBeNull();
  });
});
