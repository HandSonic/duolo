import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { Connection, type State } from "./connection";
import { codeOf } from "./SignIn";

/** The server's end of the page's WebSockets. */
class Socket {
  static all: Socket[] = [];
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: unknown }) => void;
  onclose?: () => void;
  constructor() {
    Socket.all.push(this);
  }
  send(text: string) {
    this.sent.push(text === "ping" ? text : JSON.parse(text));
  }
  close() {
    this.onclose?.();
  }
  say(message: unknown) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

const settled = () => new Promise((done) => setTimeout(done, 20));
const hello = { token: null, ticket: "t", build: "1", instance: "a" };
let states: State[];
let notes: string[];
let again: ReturnType<typeof vi.fn>;
const connect = (code: string | null) => {
  // Those of earlier tests are still there, and hear of the window's events too.
  const mine = { states, notes, again };
  return new Connection(code, { state: (s) => mine.states.push(s), notify: (m) => mine.notes.push(m), again: mine.again });
};

beforeEach(() => {
  localStorage.clear();
  [Socket.all, states, notes, again] = [[], [], [], vi.fn()];
  vi.stubGlobal("WebSocket", Socket);
});
afterEach(() => vi.unstubAllGlobals());

it("trades the link's code for a token, and signs in with that from then on", async () => {
  connect("c0de");
  const [first] = Socket.all;
  first.onopen!();
  expect(first.sent[0]).toMatchObject({ code: "c0de" });
  first.say({ ...hello, token: "secret" });
  await settled();
  expect(states).toEqual(["open"]);
  expect(localStorage.getItem("duolo.web.token")).toBe("secret");
  first.close();
  expect(states).toEqual(["open", "lost"]);
  window.dispatchEvent(new Event("online"));
  Socket.all[1].onopen!();
  expect(Socket.all[1].sent[0]).toMatchObject({ token: "secret" });
  expect(Socket.all[1].sent[0].code).toBeUndefined();
});

it("stops trying once it is refused", async () => {
  localStorage.setItem("duolo.web.token", "old");
  connect(null);
  Socket.all[0].onopen!();
  Socket.all[0].say({ refused: true });
  await settled();
  expect(states).toEqual(["refused"]);
  expect(localStorage.getItem("duolo.web.token")).toBeNull();
  window.dispatchEvent(new Event("online"));
  expect(Socket.all).toHaveLength(1);
});

it("asks again after a lost connection, unless the server was started again meanwhile", async () => {
  localStorage.setItem("duolo.web.token", "secret");
  const connection = connect(null);
  const back = async (instance: string) => {
    const socket = Socket.all[Socket.all.length - 1];
    socket.onopen!();
    socket.say({ ...hello, instance });
    await settled();
    return socket;
  };
  let socket = await back("a");
  const kept = connection.call("create_task", { project: "p" });
  await settled();
  const { id, key } = socket.sent[1];
  socket.close();
  await expect(connection.call("snapshot")).rejects.toMatchObject({ code: "webOffline" });
  window.dispatchEvent(new Event("online"));
  socket = await back("a");
  expect(again).toHaveBeenCalledTimes(1);
  expect(socket.sent[1]).toMatchObject({ id, key, method: "create_task" });
  socket.say({ id, result: 7 });
  await expect(kept).resolves.toBe(7);

  const unsure = connection.call("merge", {});
  await settled();
  socket.close();
  window.dispatchEvent(new Event("online"));
  const failed = expect(unsure).rejects.toMatchObject({ code: "webUncertain" });
  socket = await back("b");
  await failed;
  expect(socket.sent).toHaveLength(1);
});

it("leaves to the UI what that sets up anew after a lost connection", async () => {
  localStorage.setItem("duolo.web.token", "secret");
  const connection = connect(null);
  Socket.all[0].onopen!();
  Socket.all[0].say(hello);
  await settled();
  const attached = expect(connection.call("attach", { task: 1 }, false)).rejects.toMatchObject({ code: "webOffline" });
  await settled();
  Socket.all[0].close();
  window.dispatchEvent(new Event("online"));
  Socket.all[1].onopen!();
  Socket.all[1].say(hello);
  await attached;
  expect(Socket.all[1].sent).toHaveLength(1);
});

it("asks a connection that was silent whether it is there, before giving it up", async () => {
  localStorage.setItem("duolo.web.token", "secret");
  vi.useFakeTimers();
  try {
    connect(null);
    const [socket] = Socket.all;
    socket.onopen!();
    socket.say(hello);
    await vi.advanceTimersByTimeAsync(1);
    // Hidden, its timers were held back.
    vi.setSystemTime(Date.now() + 50_000);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(states).toEqual(["open"]);
    expect(socket.sent[socket.sent.length - 1]).toBe("ping");
    await vi.advanceTimersByTimeAsync(100);
    socket.say({ method: "pong" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(states).toEqual(["open"]);

    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(states).toEqual(["open", "lost"]);
  } finally {
    vi.useRealTimers();
  }
});

it("notices a network that went away without a word", async () => {
  localStorage.setItem("duolo.web.token", "secret");
  vi.useFakeTimers();
  try {
    connect(null);
    const [socket] = Socket.all;
    // Nobody answers that it is closed, so the browser doesn't say it is.
    socket.close = () => {};
    socket.onopen!();
    socket.say(hello);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(states).toEqual(["open", "lost"]);
    expect(Socket.all.length).toBeGreaterThan(1);
    // Heard of at last, when there is another one.
    const tried = Socket.all.length;
    socket.onclose!();
    Socket.all[tried - 1].onopen!();
    Socket.all[tried - 1].say(hello);
    await vi.advanceTimersByTimeAsync(1);
    expect(states).toEqual(["open", "lost", "open"]);
    expect(Socket.all).toHaveLength(tried);
  } finally {
    vi.useRealTimers();
  }
});

it("shows a link's code with the token it has, so the server keeps it as one browser", () => {
  localStorage.setItem("duolo.web.token", "secret");
  connect("c0de");
  Socket.all[0].onopen!();
  expect(Socket.all[0].sent[0]).toMatchObject({ code: "c0de", token: "secret" });
});

it("doesn't send what the server would hang up on", async () => {
  localStorage.setItem("duolo.web.token", "secret");
  const connection = connect(null);
  const [socket] = Socket.all;
  socket.onopen!();
  socket.say(hello);
  await settled();
  await expect(connection.call("write", { data: "x".repeat(33 * 1024 * 1024) })).rejects.toMatchObject({ code: "internal" });
  expect(socket.sent).toHaveLength(1);
});

it("keeps the order of messages when a large one came compressed", async () => {
  localStorage.setItem("duolo.web.token", "secret");
  connect(null);
  const [socket] = Socket.all;
  socket.onopen!();
  socket.say(hello);
  const large = new Blob([JSON.stringify({ method: "large", params: "x".repeat(200_000) })]);
  const packed = await new Response(large.stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer();
  socket.onmessage!({ data: packed });
  socket.say({ method: "small" });
  await expect.poll(() => notes).toEqual(["large", "small"]);
});

it("takes a sign-in link, or its code alone", () => {
  const code = "0123456789abcdef".repeat(4);
  expect(codeOf(` http://127.0.0.1:7420/#code=${code}\n`)).toBe(code);
  expect(codeOf(code)).toBe(code);
  expect(codeOf("http://127.0.0.1:7420/")).toBeNull();
  expect(codeOf("")).toBeNull();
});
