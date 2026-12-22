import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { Failure, object, providerFailure, type Fields } from "./config.ts";

type Id = number | string;
type Pending = { resolve(value: Fields): void; reject(error: Failure): void; timer: NodeJS.Timeout | undefined };

/** One owner per child. Each request settles once. Closing invalidates every pending request. */
export class Rpc {
  #child: ChildProcessWithoutNullStreams;
  #pending = new Map<number, Pending>();
  #id = 0;
  #failure?: Failure;
  #exit: Promise<void>;

  constructor(executable: string, appDataDir: string, cwd: string, env: NodeJS.ProcessEnv,
    private readonly update: (params: Fields) => void,
    private readonly requestFromAgent: (method: string, params: Fields) => Promise<Fields>,
  ) {
    try { this.#child = spawn(executable, ["acp", "--app-data-dir", appDataDir], { cwd, env, stdio: "pipe" }); }
    catch { throw new Failure("process_exit", "unable to spawn agy"); }
    this.#exit = new Promise(resolve => {
      this.#child.once("close", (code, signal) => {
        this.#fail(new Failure("process_exit", `agy exited (${code ?? signal ?? "unknown"})`));
        resolve();
      });
    });
    this.#child.on("error", () => this.#fail(new Failure("process_exit", "unable to start agy")));
    this.#child.stdin.on("error", () => this.#fail(new Failure("process_exit", "agy stdin closed")));
    this.#child.stderr.resume();
    const lines = createInterface({ input: this.#child.stdout, crlfDelay: Infinity });
    lines.on("line", line => this.#receive(line));
  }

  get closed(): boolean { return this.#failure !== undefined; }

  #fail(error: Failure): void {
    if (this.#failure) return;
    this.#failure = error;
    for (const { timer, reject } of this.#pending.values()) {
      clearTimeout(timer);
      reject(error);
    }
    this.#pending.clear();
  }

  #send(value: Fields): void {
    if (this.#failure) throw this.#failure;
    this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...value })}\n`);
  }

  #respond(id: Id, response: Fields): void {
    if (!this.closed) this.#send({ id, ...response });
  }

  #receive(line: string): void {
    if (this.closed || !line.trim()) return;
    let decoded: unknown;
    try { decoded = JSON.parse(line); }
    catch { this.#fail(new Failure("protocol", "invalid agy JSON-RPC line")); return; }
    const message = object(decoded);
    const { id, method } = message;
    if (message.jsonrpc !== "2.0") {
      this.#fail(new Failure("protocol", "invalid JSON-RPC envelope"));
      return;
    }
    if (typeof method === "string") {
      const params = object(message.params);
      if (typeof id === "string" || typeof id === "number") {
        void this.requestFromAgent(method, params).then(
          result => this.#respond(id, { result }),
          () => this.#respond(id, { error: { code: -32601, message: "Unsupported ACP client request" } }),
        );
      } else if (method === "session/update") {
        try { this.update(params); }
        catch { this.#fail(new Failure("protocol", "invalid session update")); }
      }
      return;
    }
    const pending = typeof id === "number" ? this.#pending.get(id) : undefined;
    if (!pending || typeof id !== "number") return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error !== undefined) pending.reject(providerFailure(message.error));
    else if (Object.hasOwn(message, "result")) pending.resolve(object(message.result));
    else pending.reject(new Failure("protocol", "JSON-RPC response omitted result and error"));
  }

  request(method: string, params: Fields, timeout: number): Promise<Fields> {
    if (this.#failure) return Promise.reject(this.#failure);
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      const timer = timeout > 0 ? setTimeout(() => {
        this.#pending.delete(id);
        reject(new Failure("timeout", `${method} exceeded ${timeout} ms`));
      }, timeout) : undefined;
      this.#pending.set(id, { resolve, reject, timer });
      this.#send({ id, method, params });
    });
  }

  notify(method: string, params: Fields): void { this.#send({ method, params }); }

  /** First close fences output. SIGKILL is the bounded fallback after stdin EOF and SIGTERM. */
  async dispose(graceMs: number): Promise<void> {
    this.#fail(new Failure("process_exit", "agy connection closed"));
    this.#child.stdin.end();
    const exited = async (ms: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try { return await Promise.race([this.#exit.then(() => true), new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); })]); }
      finally { clearTimeout(timer); }
    };
    if (await exited(graceMs)) return;
    this.#child.kill("SIGTERM");
    if (await exited(graceMs)) return;
    this.#child.kill("SIGKILL");
    if (!(await exited(graceMs))) throw new Failure("process_exit", "agy exit could not be confirmed");
  }
}
