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

/**
 * Finds a channel toggle by part of its accessible name, such as
 * `Channel 1: Alpha (µV)`, in the whole page or one card.
 */
function checkbox(
  label: string,
  root: ParentNode = document,
): HTMLInputElement {
  const input = [
    ...root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'),
  ].find((item) => item.getAttribute("aria-label")?.includes(label));
  if (!input) throw new Error(`Missing ${label} checkbox`);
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

/** Page text with whitespace runs collapsed, as a reader sees it. */
function text(): string {
  return document.body.textContent?.replace(/\s+/g, " ") ?? "";
}

/** Titles of the stream cards on screen, in order. */
function cardTitles(): (string | null)[] {
  return [...document.querySelectorAll('[data-slot="card-title"]')].map(
    (item) => item.textContent,
  );
}

/** Names listed in the sidebar group with this label, in order. */
function sidebarGroup(label: string): string[] {
  const group = [...document.querySelectorAll('[data-sidebar="group"]')].find(
    (item) =>
      item
        .querySelector('[data-sidebar="group-label"]')
        ?.textContent?.trim() === label,
  );
  return [
    ...(group?.querySelectorAll('[data-sidebar="menu-button"]') ?? []),
  ].map((item) => item.textContent?.trim() ?? "");
}

/** The connection state the sidebar footer reports. */
function statusText(): string | undefined {
  return document.querySelector(".conn")?.textContent?.trim();
}

/** The top bar's stream and channel counts. */
function summary(): string | undefined {
  return document.querySelector(".topbar p")?.textContent?.trim();
}

/** The focused view shows exactly this stream, full size, selected in the sidebar. */
function expectFocused(name: string): void {
  expect(cardTitles()).toEqual([name]);
  expect(
    document.querySelector('[data-slot="card"]')?.getAttribute("data-size"),
  ).toBe("default");
  expect(button(name).getAttribute("aria-pressed")).toBe("true");
  expect(document.querySelector("h1")?.textContent).toBe(name);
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
  trackSubscriptions(streams.inactiveStreams);
  trackSubscriptions(transport.websocketStore.discovering);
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

describe("dashboard route", () => {
  it("starts empty, connects, and discovers streams on request", () => {
    const socket = MockWebSocket.instances[0];
    expect(text()).toContain("No streams connected");
    expect(text()).toContain(
      "No streams yet. Start your LSL sources, then run Discover.",
    );
    expect(statusText()).toBe("Connecting…");
    expect(button("Discover").disabled).toBe(true);
    // A first connection attempt is not a lost connection.
    expect(document.querySelector(".banner")).toBeNull();
    socket.open();
    runtime.flushSync();
    expect(statusText()).toBe("Connected");

    click("Discover");
    expect(socket.sent).toEqual([JSON.stringify({ command: "discover" })]);
    expect(button("Discovering…").disabled).toBe(true);
    socket.message({ type: "discover_result", streams: ["Found EEG"] });
    runtime.flushSync();

    expect(button("Discover").disabled).toBe(false);
    expect(sidebarGroup("Inactive")).toEqual(["Found EEG"]);
    expect(
      document
        .querySelector('[aria-label="Inactive streams"] [data-sidebar="menu"]')
        ?.classList.contains("opacity-50"),
    ).toBe(true);
    expect(summary()).toBe("0 streams · 0 channels · 1 inactive");
    expect(text()).toContain(
      "Waiting for data The server found 1 stream, but none has sent samples yet.",
    );
    expect(text()).not.toContain("No streams yet");
    expect(cardTitles()).toEqual([]);
  });

  it("moves inactive streams into their groups as data arrives", () => {
    const socket = MockWebSocket.instances[0];
    socket.open();
    // The server lists every polled stream to each new connection.
    socket.message({ type: "discover_result", streams: ["Quiet", "EEG"] });
    runtime.flushSync();
    expect(sidebarGroup("Inactive")).toEqual(["EEG", "Quiet"]);

    receive(socket, batch("EEG", { stream_type: "EEG" }));
    expect(sidebarGroup("EEG")).toEqual(["EEG"]);
    expect(sidebarGroup("Inactive")).toEqual(["Quiet"]);
    expect(summary()).toBe("1 stream · 2 channels · 1 inactive");

    // Selecting an inactive stream waits for it, then shows it when it starts.
    click("Quiet");
    expect(document.querySelector("h1")?.textContent).toBe("Quiet");
    expect(button("Quiet").getAttribute("aria-pressed")).toBe("true");
    expect(text()).toContain(
      "Waiting for data Quiet has not sent samples yet.",
    );
    expect(cardTitles()).toEqual([]);
    receive(socket, batch("Quiet", { stream_type: "Gaze" }));
    expectFocused("Quiet");
    expect(
      document.querySelector('[aria-label="Inactive streams"]'),
    ).toBeNull();
    expect(sidebarGroup("Streams")).toEqual(["Quiet"]);
    expect(summary()).toBe("2 streams · 4 channels");
  });

  it("shows every stream with data in the overview, EEG first and full width", () => {
    const socket = MockWebSocket.instances[0];
    receive(
      socket,
      batch("Z markers", {
        stream_type: "Markers",
        samples: [["start", "cue"]],
      }),
      batch("A numeric"),
      batch("B EEG", { stream_type: "EEG" }),
    );
    expect(document.querySelector("h1")?.textContent).toBe("All streams");
    expect(button("All streams").getAttribute("aria-pressed")).toBe("true");
    expect(cardTitles()).toEqual(["B EEG", "A numeric", "Z markers"]);
    const cards = [...document.querySelectorAll('[data-slot="card"]')];
    expect(cards.map((card) => card.getAttribute("data-size"))).toEqual([
      "sm",
      "sm",
      "sm",
    ]);
    expect(
      cards.map((card) => card.parentElement?.classList.contains("span-full")),
    ).toEqual([true, false, false]);
    expect(document.querySelector('[aria-label="Latest readings"]')).toBeNull();
    expect(
      document.querySelector('[aria-label="Marker events"]')?.textContent,
    ).toContain("start");
    expect(charts).toHaveLength(2);
    expect(sidebarGroup("EEG")).toEqual(["B EEG"]);
    expect(sidebarGroup("Streams")).toEqual(["A numeric", "Z markers"]);
    expect(summary()).toBe("3 streams · 6 channels");

    click("A numeric");
    expectFocused("A numeric");
    expect(
      document.querySelector('[aria-label="Latest readings"]'),
    ).not.toBeNull();
    toggle("Alpha");

    click("All streams");
    expect(cardTitles()).toEqual(["B EEG", "A numeric", "Z markers"]);
    const numericCard = document.querySelectorAll('[data-slot="card"]')[1];
    // The overview card shares the stream's channel selection.
    expect(checkbox("Alpha", numericCard).checked).toBe(false);
    expect(checkbox("Beta", numericCard).checked).toBe(true);
  });

  it("preserves per-stream selections through Clear, reconnect and new transport data", () => {
    const socket = MockWebSocket.instances[0];
    socket.open();
    receive(socket, batch("EEG", { stream_type: "EEG" }), batch("Numeric"));
    click("EEG");
    toggle("Alpha");
    expect(charts.at(-1)?.data[1]).toEqual(
      streams.streamHistory.get("EEG")?.values[1],
    );
    click("Numeric");
    toggle("Beta");
    const numericChart = charts.at(-1)!;
    const numericOptions = numericChart.options;
    const numericHistory = streams.streamHistory.get("Numeric")!;
    // Chart ownership must remain detached from ingestion before publication.
    expect(numericChart.data[0]).toEqual(numericHistory.timestamps);
    expect(numericChart.data[0]).not.toBe(numericHistory.timestamps);
    expect(numericChart.data[1]).toEqual(numericHistory.values[0]);
    expect(numericChart.data[1]).not.toBe(numericHistory.values[0]);

    click("Clear");
    expectFocused("Numeric");
    expect(streams.streamHistory.size).toBe(2);
    expect(numericChart.data).toEqual([[], []]);
    expect(charts.at(-1)).toBe(numericChart);
    expect(numericChart.options).toBe(numericOptions);
    expect(
      document.querySelector('[aria-label="Latest readings"]')?.textContent,
    ).toContain("1.25");
    expect(get(visibility.channelVisibility).Numeric?.visibleIndices).toEqual([
      0,
    ]);
    expect(get(visibility.channelVisibility).EEG?.visibleIndices).toEqual([1]);

    click("EEG");
    expect(checkbox("Alpha").checked).toBe(false);
    expect(checkbox("Beta").checked).toBe(true);
    expect(document.querySelector(".banner")).toBeNull();
    socket.onclose?.();
    runtime.flushSync();
    expect(statusText()).toBe("Disconnected");
    expect(document.querySelector(".banner")?.textContent).toContain(
      "Lost connection to the MoBI-View server",
    );
    expect(button("Discover").disabled).toBe(true);
    click("Reconnect");
    expect(socket.close).toHaveBeenCalledOnce();
    expect(socket.onmessage).toBeNull();
    expect(MockWebSocket.instances).toHaveLength(2);
    // Retries pass through connecting; the banner stays until a socket opens.
    expect(statusText()).toBe("Connecting…");
    expect(document.querySelector(".banner")).not.toBeNull();
    const fresh = MockWebSocket.instances[1];
    fresh.open();
    runtime.flushSync();
    expect(document.querySelector(".banner")).toBeNull();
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
    expectFocused("EEG");
    expect(checkbox("Alpha").checked).toBe(false);
    expect(charts.at(-1)?.options.series.map((series) => series.label)).toEqual(
      ["EEG time (s)", "Beta"],
    );
    expect(charts.at(-1)?.data).toEqual([[11], [40]]);
    expect(charts.at(-1)?.data[1]).toEqual(
      streams.streamHistory.get("EEG")?.values[1],
    );
    expect(
      document.querySelector('[aria-label="Latest readings"]')?.textContent,
    ).toContain("30.00");
    expect(
      document.querySelector('[aria-label="Latest readings"]')?.textContent,
    ).toContain("µV");
    click("Numeric");
    expectFocused("Numeric");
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
    expectFocused("B");
    expect(charts.at(-1)).toBe(bChart);
    expect(checkbox("Beta").checked).toBe(false);

    click("A");
    expectFocused("A");
    expect(checkbox("Alpha").checked).toBe(true);
    expect(checkbox("Beta").checked).toBe(true);
    expect(get(visibility.channelVisibility).A?.visibleIndices).toEqual([0, 1]);
    expect(get(visibility.channelVisibility).B?.visibleIndices).toEqual([0]);
    expect(charts.at(-1)?.data).toEqual([[12], [30], [40]]);
    expect(charts.at(-1)?.data[1]).toEqual(
      streams.streamHistory.get("A")?.values[0],
    );
    expect(charts.at(-1)?.data[2]).toEqual(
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
    click("Markers");
    expectFocused("Markers");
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
    expectFocused("Markers");
    expect(text()).toContain("No marker events for visible channels");
    socket.onclose?.();
    runtime.flushSync();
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
    expectFocused("Changing");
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
    expectFocused("Changing");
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
    expect(subscriptions.length).toBeGreaterThanOrEqual(6);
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
