import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { Failure, object, text } from "./config.ts";
import type { IrcSettings } from "./omp-settings.ts";
import type { RecordState } from "./store.ts";

/** A FIFO permit is held only while a turn is executing, never by an idle ACP transport. */
export class TurnPool {
  #active = 0;
  #waiting = new Set<() => void>();

  async run<T>(settings: IrcSettings, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    const max = settings.get?.("task.maxConcurrency");
    const ready = Promise.withResolvers<void>();
    const acquire = () => {
      if (typeof max === "number" && max > 0 && this.#active >= max) return;
      this.#waiting.delete(acquire);
      this.#active++;
      ready.resolve();
    };
    const abort = () => {
      if (this.#waiting.delete(acquire)) ready.reject(new Failure("cancelled", "cancelled in the task queue"));
    };
    this.#waiting.add(acquire);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort(); else acquire();
    try { await ready.promise; } finally { signal.removeEventListener("abort", abort); }
    try {
      if (signal.aborted) throw new Failure("cancelled", "turn cancelled before execution");
      return await work();
    } finally {
      this.#active--;
      this.#waiting.values().next().value?.();
    }
  }
}

/** Refuse an unavailable or incompatible backend before registration; never run in the source as a fallback. */
export function isolationBackend(settings: IrcSettings): string {
  if (settings.get?.("task.isolation.enabled") !== true) throw new Failure("configuration", "Subagent isolated execution requires task.isolation.enabled");
  const backend = settings.get?.("isolation.backend");
  if (backend && backend !== "auto" || settings.get?.("task.isolation.merge") === "branch") {
    throw new Failure("configuration", "agy isolation requires isolation.backend=auto and patch merge");
  }
  const executable = Bun.which(text(settings.get?.("ovnfs.path", true)) ?? "ovnfs");
  if (!executable) throw new Failure("configuration", "agy isolated tasks require ovnfs");
  return executable;
}

async function checkoutCommand(cwd: string, executable: string, args: string[]): Promise<string> {
  const child = Bun.spawn([executable, ...args], { cwd, stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const [code, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (code !== 0) throw new Failure("configuration", `ovnfs ${args[0]} failed (exit ${code})`);
  return output.trim();
}

/** Persist the actual checkout for follow-ups. A conflict never partially applies work to the parent. */
export async function createCheckout(state: RecordState, settings: IrcSettings): Promise<void> {
  const name = `agy-${state.key}`;
  const response = await checkoutCommand(state.cwd, isolationBackend(settings), ["new", state.cwd, "--name", name, "--json"]);
  const checkout = object(JSON.parse(response).checkout);
  const root = text(checkout.path);
  const source = text(checkout.source);
  if (!root || !source || !isAbsolute(root) || !isAbsolute(source) || checkout.name !== name || root === source) {
    throw new Failure("configuration", `Invalid ovnfs checkout metadata for ${name}`);
  }
  // ovnfs promotes a nested cwd to its repository root; the child must still start in that same subdirectory.
  const subdir = relative(await realpath(source), await realpath(state.cwd));
  if (subdir === ".." || subdir.startsWith(".." + sep) || isAbsolute(subdir)) throw new Failure("configuration", "Unexpected ovnfs source root");
  state.checkout = { name, path: join(root, subdir) };
}

/** Only the extension's own fresh, unused reservation may be discarded automatically. */
export async function discardCheckout(state: RecordState, settings: IrcSettings): Promise<void> {
  if (state.checkout && !state.sessionId) await checkoutCommand(state.cwd, isolationBackend(settings), ["rm", state.checkout.name]);
}

/** Return a recovery hint outside the result payload so a JSON result stays parseable. */
export async function applyCheckout(state: RecordState, settings: IrcSettings): Promise<void> {
  if (!state.checkout || settings.get?.("task.isolation.apply") === false) return;
  try { await checkoutCommand(state.cwd, isolationBackend(settings), ["apply", state.checkout.name, "--atomic"]); }
  catch { throw new Failure("configuration", `Could not apply isolated changes; recover checkout ${state.checkout.name} at ${state.checkout.path}`); }
}
