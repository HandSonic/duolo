/**
 * The page's one connection to its server (`duolo serve --web`, docs/design/web-client.md): signing in, JSON-RPC over a
 * WebSocket, and connecting again when the network was gone. Nothing here knows the UI; see `bridge.ts`.
 */

const TOKEN = "duolo.web.token";
/** Sent this often, so either side notices a network that went away without a word. */
const PING_MS = 15_000;
/** A ping not answered for this long: the connection is gone whatever the browser thinks. */
const ANSWER_MS = 30_000;
/** The same when the user comes back to the page, perhaps after the computer slept. */
const ANSWER_SOON_MS = 5_000;
const CONNECT_MS = 20_000;
/** The server hangs up on a longer message (`MAX_MESSAGE` in crates/duolo-host/src/web/socket.rs). */
const MAX_MESSAGE = 32 * 1024 * 1024;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

export type State =
  | "connecting"
  | "open"
  /** It was open; trying again. */
  | "lost"
  /** Not signed in (any more): a new link is needed. */
  | "refused";

/** Errors in the shape the backend's have (`duolo_host::Error`), so the UI words them the same way. */
export const problem = (code: string, params: Record<string, string> = {}) => ({ code, params, message: code });

interface Waiting {
  id: number;
  /** As it is sent, also when it is asked again. */
  text: string;
  again: boolean;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

interface Hello {
  refused?: boolean;
  token?: string | null;
  ticket: string;
  build: string;
  /** This run of the server: another one doesn't know what was asked of the one before. */
  instance: string;
}

export class Connection {
  state: State = "connecting";
  /** Goes in the address of pictures, which can't sign in themselves. */
  ticket = "";
  private socket: WebSocket | null = null;
  private code: string | null;
  private build: string | null = null;
  private instance: string | null = null;
  private waiting = new Map<number, Waiting>();
  private nextId = 1;
  /** This page, whichever connection it has. */
  readonly page = Math.random().toString(36).slice(2) + Date.now().toString(36);
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private heard = 0;
  /** Calls made before the first connection wait for it; later ones fail while there is none. */
  private started: Promise<void>;
  private start!: () => void;

  constructor(
    code: string | null,
    private readonly on: {
      state(state: State): void;
      notify(method: string, params: any): void;
      /** Connected again: what was missed meanwhile is up to the UI to ask for. */
      again(): void;
    },
  ) {
    this.code = code;
    this.started = new Promise((resolve) => (this.start = resolve));
    const soon = () => this.state === "lost" && this.connect();
    window.addEventListener("online", soon);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) return;
      this.ping(ANSWER_SOON_MS);
      soon();
    });
    setInterval(() => this.ping(), PING_MS);
    if (code || localStorage.getItem(TOKEN)) this.connect();
    else this.become("refused");
  }

  /** Signs in with the code of a link. */
  signIn(code: string) {
    this.code = code;
    this.become("connecting");
    this.connect();
  }

  /** `again`: asked again when the connection is lost before the answer came. Not for what the UI sets up anew then. */
  async call(method: string, params?: unknown, again = true): Promise<unknown> {
    await this.started;
    if (this.state !== "open") throw problem("webOffline");
    const id = this.nextId++;
    const key = `${this.page}-${id}`;
    const text = JSON.stringify({ id, key, method, params: params ?? null });
    // It would end the connection, and the next one as well when it is asked again there. A character is up to three bytes.
    if (text.length > MAX_MESSAGE / 3 && new Blob([text]).size > MAX_MESSAGE) {
      throw problem("internal", { message: `${method}: over ${MAX_MESSAGE} bytes` });
    }
    return new Promise((resolve, reject) => {
      const waiting = { id, text, again, resolve, reject };
      this.waiting.set(id, waiting);
      this.ask(waiting);
    });
  }

  private ask({ text }: Waiting) {
    this.socket!.send(text);
  }

  private become(state: State) {
    if (this.state === state) return;
    this.state = state;
    this.on.state(state);
  }

  /** Asks whether the server is there, and gives the connection up when nothing at all came within `answer` ms. How long
   *  it was silent before says nothing: a hidden page's timers are held back by the browser. */
  private ping(answer = ANSWER_MS) {
    const socket = this.socket;
    if (this.state !== "open" || !socket) return;
    const asked = Date.now();
    socket.send("ping");
    setTimeout(() => {
      if (this.socket !== socket || this.heard >= asked) return;
      // Held back too, or the computer slept: the answer may be waiting to be read.
      if (Date.now() - asked > 2 * answer) this.ping(ANSWER_SOON_MS);
      else this.giveUp(socket);
    }, answer);
  }

  /** The browser says that a socket it closes is closed only once the other end answered that, or after a minute or
   *  more. With the network gone nobody answers: it isn't waited for. */
  private giveUp(socket: WebSocket) {
    this.lose(socket);
    socket.close();
  }

  private lose(socket: WebSocket) {
    if (this.socket !== socket) return;
    this.socket = null;
    if (this.state === "refused") return;
    if (this.build !== null) this.become("lost");
    this.retry = setTimeout(() => this.connect(), RETRY_MS[Math.min(this.failures++, RETRY_MS.length - 1)]);
  }

  private connect() {
    clearTimeout(this.retry);
    if (this.socket) return;
    const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    const slow = setTimeout(() => this.giveUp(socket), CONNECT_MS);
    socket.onopen = () => {
      const token = localStorage.getItem(TOKEN);
      const deflate = typeof DecompressionStream === "function";
      // With both, the browser stays the one it was signed in as.
      const who = { ...(this.code ? { code: this.code } : {}), ...(token ? { token } : {}) };
      socket.send(JSON.stringify({ ...who, name: browserName(), deflate }));
    };
    let hello = false;
    const receive = inOrder((text) => {
      if (this.socket !== socket) return;
      const message = JSON.parse(text);
      this.heard = Date.now();
      if (hello) return this.receive(message);
      hello = true;
      clearTimeout(slow);
      this.welcome(message);
    });
    socket.onmessage = (e) => receive(e.data);
    socket.onclose = () => {
      clearTimeout(slow);
      this.lose(socket);
    };
  }

  private welcome(hello: Hello) {
    this.code = null;
    if (hello.refused) {
      const socket = this.socket;
      // Another link may be tried before this one's end is heard of.
      this.socket = null;
      socket?.close();
      localStorage.removeItem(TOKEN);
      for (const waiting of this.waiting.values()) waiting.reject(problem("webSignedOut"));
      this.waiting.clear();
      return this.become("refused");
    }
    if (hello.token) localStorage.setItem(TOKEN, hello.token);
    // The server was updated: its page is another one now.
    if (this.build !== null && this.build !== hello.build) return location.reload();
    const again = this.build !== null;
    const same = this.instance === hello.instance;
    this.build = hello.build;
    this.instance = hello.instance;
    this.ticket = hello.ticket;
    this.failures = 0;
    this.become("open");
    // The server runs what it is asked again under the same key only once; one started since doesn't know the keys.
    for (const waiting of [...this.waiting.values()]) {
      if (same && waiting.again) this.ask(waiting);
      else {
        this.waiting.delete(waiting.id);
        waiting.reject(problem(waiting.again ? "webUncertain" : "webOffline"));
      }
    }
    this.start();
    if (again) this.on.again();
  }

  private receive(message: { id?: number; method?: string; params?: unknown; result?: unknown; error?: any }) {
    if (message.method) return this.on.notify(message.method, message.params);
    const waiting = message.id === undefined ? undefined : this.waiting.get(message.id);
    if (!waiting) return;
    this.waiting.delete(waiting.id);
    if (message.error) waiting.reject(message.error.data ?? problem("internal", { message: message.error.message }));
    else waiting.resolve(message.result ?? null);
  }
}

/** Such as "Safari, macOS": what `duolo web status` lists this browser as. */
function browserName() {
  const ua = navigator.userAgent;
  const first = (names: [string, string][]) => names.find(([mark]) => ua.includes(mark))?.[1];
  // Chrome says it is Safari too, and Edge that it is Chrome.
  const browser = first([["Edg/", "Edge"], ["Firefox/", "Firefox"], ["Chrome/", "Chrome"], ["Safari/", "Safari"]]);
  const system = first([
    ["iPhone", "iPhone"], ["iPad", "iPad"], ["Android", "Android"], ["Mac", "macOS"], ["Windows", "Windows"], ["Linux", "Linux"],
  ]);
  return [browser, system].filter(Boolean).join(", ") || ua;
}

/** Large messages come compressed, which takes a moment to undo: the ones after them wait, or a terminal's output
 *  would change places. */
function inOrder(take: (text: string) => void) {
  const queue: (string | ArrayBuffer)[] = [];
  let busy = false;
  const work = async () => {
    busy = true;
    while (queue.length > 0) {
      const data = queue.shift()!;
      try {
        take(typeof data === "string" ? data : await inflate(data));
      } catch (err) {
        console.error("message", err);
      }
    }
    busy = false;
  };
  return (data: string | ArrayBuffer) => {
    queue.push(data);
    if (!busy) void work();
  };
}

async function inflate(data: ArrayBuffer) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate"));
  return new Response(stream).text();
}
