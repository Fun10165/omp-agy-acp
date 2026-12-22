import { validator } from "./assignment.ts";
import type { IrcSettings } from "./omp-settings.ts";
import { configureAcpSession } from "./acp-options.ts";
import { Failure, object, text, type Config, type Fields } from "./config.ts";
import type { Context, Incoming, RunTurn } from "./host.ts";
import { permission } from "./permission.ts";
import { Projection } from "./projection.ts";
import { Rpc } from "./rpc.ts";
import type { RecordState, Store } from "./store.ts";

type Phase = "cold" | "connecting" | "ready" | "running" | "disposing" | "closed";
type InboxEntry = { message: Incoming; recorded: boolean };
type PromptResult = { response: Fields } | { failure: Failure };
type PromptAttempt = {
  wake: { promise: Promise<void>; resolve(): void };
  wakeCheck?: NodeJS.Immediate;
  steers: InboxEntry[];
  permissions: AbortController;
  state: "pending" | "cancelling" | "queued" | "settled";
};
type ActiveTurn = {
  turn: RunTurn;
  projection?: Projection;
  signal: AbortSignal;
  settled: Promise<void>;
  prompt?: PromptAttempt;
  continuing: InboxEntry[];
};
const oauthLoginHint = "Sign in using `agy` or `agy acp --login`, then retry.";

function formatIncoming(message: Incoming, parent: string): string {
  if (message.operator) return message.text;
  const body = message.text.replace(/<(?=\s*\/?\s*(?:irc|system-[a-z][a-z-]*)(?![\w-]))/gi, "&lt;");
  return message.from === parent ? `<irc from="parent" agent="${parent}">\n${body}\n</irc>`
    : `<irc>\nIncoming IRC message from agent \x60${message.from}\x60:\n\n${body}\n</irc>`;
}

/** Owns exactly one ACP connection and one prompt at a time. Close fences late callbacks. */
export class Conversation {
  #phase: Phase = "cold";
  #rpc?: Rpc;
  #timer?: NodeJS.Timeout;
  #cleanup?: Promise<void>;
  #queue: InboxEntry[] = [];
  #active?: ActiveTurn;
  #lifetime = new AbortController();
  #sessionCapabilities: Fields = {};
  #restorable = false;
  #ended = false;

  constructor(readonly state: RecordState, private config: Config, private context: Context,
    private store: Store, private env: NodeJS.ProcessEnv, private onClosed: () => void, private settings: IrcSettings,
    private reportStep: (output: string) => Promise<void>) {}

  #checkInbox(): void {
    if (this.#ended) throw new Failure("cancelled", "external agent closed");
    const active = this.#active;
    if (this.#queue.length + (active?.prompt?.steers.length ?? 0) >= 100) throw new Failure("configuration", "external agent inbox is full");
  }

  #record(turn: RunTurn, message: Incoming): void {
    turn.append({ role: "user", content: formatIncoming(message, this.context.agent.id), timestamp: Date.now() });
  }

  /** Retain input for the next turn. Record operator input immediately when there is a transcript writer. */
  enqueue(message: Incoming): void {
    this.#checkInbox();
    const active = this.#active;
    const recorded = !!(message.operator && active && !active.signal.aborted);
    if (recorded) this.#record(active.turn, message);
    this.#queue.push({ message, recorded });
  }

  /** Coalesce duplicate deliveries only while the same interruption is pending. */
  steer(message: Incoming): boolean {
    const active = this.#active;
    if (!active || active.signal.aborted || message.broadcast) return false;
    const prompt = active.prompt;
    if (prompt?.state !== "pending" && prompt?.state !== "cancelling") return false;
    this.#checkInbox();
    if (prompt.steers.some(({ message: m }) => m.from === message.from && m.operator === message.operator && m.text === message.text)) return true;
    active.projection!.flush();
    this.#record(active.turn, message);
    prompt.steers.push({ message, recorded: true });
    this.#scheduleSteering(active, prompt);
    return true;
  }

  /** Wake only after the current ACP read, so further tool updates and a final prompt response can settle first. */
  #scheduleSteering(active: ActiveTurn, prompt: PromptAttempt): void {
    if (prompt.state !== "pending" || !prompt.steers.length || active.projection!.hasActiveTools || prompt.wakeCheck) return;
    prompt.wakeCheck = setImmediate(() => {
      prompt.wakeCheck = undefined;
      if (prompt.state === "pending" && !active.signal.aborted && !active.projection!.hasActiveTools) prompt.wake.resolve();
    });
  }

  #queueSteers(entries: InboxEntry[], reason?: string): void {
    if (!entries.length) return;
    this.#queue.push(...entries.splice(0));
    if (reason) this.context.ui.notify(`agy steering failed: ${reason}. The messages are queued for the next turn.`, "error");
  }

  async #connect(signal: AbortSignal): Promise<Rpc> {
    if (this.#cleanup) await this.#cleanup;
    signal.throwIfAborted();
    if (this.#rpc && !this.#rpc.closed) return this.#rpc;
    if (this.#rpc) await this.#drop(false);
    signal.throwIfAborted();
    this.#phase = "connecting";
    const cwd = this.state.checkout?.path ?? this.state.cwd;
    const rpc = new Rpc(this.config.executable, this.config.appDataDir, cwd, this.env,
      params => {
        const active = this.#active;
        const prompt = active?.prompt;
        if (this.#rpc !== rpc || !active || !prompt || active.signal.aborted || params.sessionId !== this.state.sessionId) return;
        active.projection!.update(object(params.update));
        this.#scheduleSteering(active, prompt);
      }, async (method, params) => {
        if (method !== "session/request_permission") throw new Failure("protocol", "unsupported client request");
        const active = this.#active;
        const attempt = active?.prompt;
        if (this.#rpc !== rpc || !active || !attempt || params.sessionId !== this.state.sessionId) return { outcome: { outcome: "cancelled" } };
        const signal = AbortSignal.any([active.signal, attempt.permissions.signal]);
        if (signal.aborted) return { outcome: { outcome: "cancelled" } };
        const { response, ...audit } = await permission(this.config, this.context, { ...active.turn, signal }, params,
          this.state.origin === "task" && !this.state.previousId);
        try { await this.store.auditPermission(this.state, audit); }
        catch {
          this.context.ui.notify("Permission audit could not be written", "error");
        }
        if (signal.aborted || active.prompt !== attempt || this.#rpc !== rpc) return { outcome: { outcome: "cancelled" } };
        return response;
      });
    this.#rpc = rpc;
    const request = (method: string, params: Fields) => rpc.request(method, params, this.config.rpcTimeoutMs);
    const initialized = await request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "omp-agy-acp", version: "0.1.0" } });
    if (initialized.protocolVersion !== 1) throw new Failure("protocol", "agy did not negotiate ACP v1");
    const capabilities = object(initialized.agentCapabilities);
    this.#sessionCapabilities = object(capabilities.sessionCapabilities);
    this.#restorable = !!(this.#sessionCapabilities.resume || this.#sessionCapabilities.load || capabilities.loadSession);
    const params = { cwd, mcpServers: [] };
    const open = async () => {
      if (this.state.sessionId) {
        if (this.#sessionCapabilities.resume) return request("session/resume", { ...params, sessionId: this.state.sessionId });
        if (capabilities.loadSession || this.#sessionCapabilities.load) return request("session/load", { ...params, sessionId: this.state.sessionId });
        throw new Failure("protocol", "agy cannot restore this session");
      }
      return request("session/new", params);
    };
    const advertised = Array.isArray(initialized.authMethods) ? initialized.authMethods.map(object) : [];
    const protocolMethods = new Set(advertised.filter(method => method.type === undefined || method.type === "agent").map(method => method.id));
    const configured = this.config.authMethod;
    if (configured && !protocolMethods.has(configured)) {
      throw new Failure("auth", `agy did not advertise configured authMethod '${configured}' for ACP authentication`);
    }
    let opened: Fields;
    try { opened = await open(); }
    catch (error) {
      if (!(error instanceof Failure) || error.kind !== "auth") throw error;
      const methodId = configured ?? ["oauth-personal", "oauth-business"].find(id => protocolMethods.has(id));
      if (!methodId) throw new Failure("auth", `agy did not advertise an OAuth method for non-interactive ACP authentication. ${oauthLoginHint}`);
      const hint = methodId.startsWith("oauth-") ? oauthLoginHint : "Check that agy can access credentials for the configured authMethod.";
      signal.throwIfAborted();
      try {
        await request("authenticate", { methodId });
      } catch (failure) {
        if (signal.aborted || !(failure instanceof Failure) || failure.kind === "quota") throw failure;
        const detail = failure.kind === "timeout" ? "timed out" : "could not complete without usable credentials";
        throw new Failure(failure.kind === "timeout" ? "timeout" : "auth", `agy ACP authentication ${detail}. ${hint}`);
      }
      signal.throwIfAborted();
      try { opened = await open(); }
      catch (failure) {
        if (!(failure instanceof Failure) || failure.kind !== "auth") throw failure;
        throw new Failure("auth", `agy still requires authentication after the ACP handshake. ${hint}`);
      }
    }
    if (!this.state.sessionId) {
      const id = text(opened.sessionId);
      if (!id) throw new Failure("protocol", "session/new omitted sessionId");
      this.state.sessionId = id;
      await this.store.save(this.state);
    }
    const catalog = await configureAcpSession(opened, this.state.sessionId, this.state, this.settings,
      params => request("session/set_config_option", params), signal);
    if (this.state.configured === false) {
      this.state.configured = true;
      await this.store.save(this.state);
    }
    try { await this.store.updateCatalog(catalog); }
    catch { this.context.ui.notify("Could not update the Antigravity model catalog", "error"); }
    this.#phase = "ready";
    return rpc;
  }
  /** Keep non-restorable providers connected. An idle transport can be released without closing its OMP handle. */
  get canPark(): boolean { return this.#restorable && this.#phase === "ready" && !this.#active && !this.#ended; }

  async park(): Promise<void> {
    if (!this.canPark) return;
    clearTimeout(this.#timer);
    await this.#drop(true);
  }


  async #drop(graceful: boolean): Promise<void> {
    if (this.#cleanup) return this.#cleanup;
    const rpc = this.#rpc;
    if (!rpc) return;
    this.#rpc = undefined;
    this.#phase = "disposing";
    this.#cleanup = (async () => {
      try {
        if (graceful && !rpc.closed && this.state.sessionId && this.#sessionCapabilities.close) {
          try { await rpc.request("session/close", { sessionId: this.state.sessionId }, this.config.cancelMs); }
          catch (error) { if (!(error instanceof Failure)) throw error; }
        }
      } finally { await rpc.dispose(this.config.cancelMs); }
    })();
    try { await this.#cleanup; }
    finally { this.#cleanup = undefined; this.#phase = this.#ended ? "closed" : "cold"; }
  }

  /** Cancel the wire prompt only. Return its terminal result within the grace period, or leave it running. */
  async #waitForCancellation(result: Promise<PromptResult>,
    stopped?: Promise<never>): Promise<PromptResult | undefined> {
    const grace = Promise.withResolvers<undefined>();
    const timer = setTimeout(() => grace.resolve(undefined), this.config.cancelMs);
    try { return await Promise.race(stopped ? [result, grace.promise, stopped] : [result, grace.promise]); }
    finally { clearTimeout(timer); }
  }

  /** Run one ACP prompt at a time. A steering cancellation never aborts the OMP turn signal. */
  async #runPrompts(active: ActiveTurn, rpc: Rpc, sessionId: string, original: string, stopped: Promise<never>): Promise<string> {
    let payload = original;
    while (true) {
      active.signal.throwIfAborted();
      const attempt: PromptAttempt = { wake: Promise.withResolvers(), steers: [], permissions: new AbortController(), state: "pending" };
      active.prompt = attempt;
      const result = rpc.request("session/prompt", { sessionId, prompt: [{ type: "text", text: payload }] }, this.config.turnTimeoutMs)
        .then<PromptResult, PromptResult>(response => ({ response }), error => {
          if (!(error instanceof Failure)) throw error;
          return { failure: error };
        }).finally(() => { attempt.state = "settled"; });
      let terminal: PromptResult | undefined;
      let cancelSent = false;
      try {
        terminal = (await Promise.race([result, attempt.wake.promise, stopped])) ?? undefined;
        if (!terminal && attempt.state !== "settled") {
          attempt.state = "cancelling";
          try {
            rpc.notify("session/cancel", { sessionId });
            cancelSent = true;
            attempt.permissions.abort();
            terminal = await this.#waitForCancellation(result, stopped);
            if (!terminal) this.#queueSteers(attempt.steers, "the active prompt did not settle after cancellation");
          } catch (error) {
            if (active.signal.aborted || !(error instanceof Failure)) throw error;
            this.#queueSteers(attempt.steers, `the active prompt could not be cancelled (${error.message})`);
          }
          if (!terminal) {
            attempt.state = "queued";
            attempt.permissions = new AbortController();
          }
        }
        terminal ??= await Promise.race([result, stopped]);
      } catch (error) {
        if (active.signal.aborted && !cancelSent && attempt.state !== "settled" && !rpc.closed) {
          try {
            rpc.notify("session/cancel", { sessionId });
            attempt.permissions.abort();
            await this.#waitForCancellation(result);
          }
          catch (failure) { if (!(failure instanceof Failure)) throw failure; }
        }
        throw error;
      } finally {
        clearImmediate(attempt.wakeCheck);
        active.prompt = undefined;
        attempt.permissions.abort();
      }

      active.signal.throwIfAborted();
      const response = "response" in terminal ? terminal.response : undefined;
      const reason = text(response?.stopReason);
      const failure = "failure" in terminal ? terminal.failure : !reason ? new Failure("protocol", "prompt response omitted stopReason") : undefined;
      // A completed response can race a steer. Deliver the accepted steer immediately, without cancelling a finished prompt.
      if (!failure && response && attempt.steers.length) active.projection!.finish(response);
      if (failure || reason === "cancelled" && attempt.steers.length === 0) {
        if (!active.continuing.length && !attempt.steers.length && !cancelSent) {
          throw failure ?? new Failure("cancelled", "agy cancelled the turn");
        }
        active.continuing.push(...attempt.steers);
        this.#queueSteers(active.continuing, failure ? `agy rejected the continuation (${failure.message})` : "agy cancelled the continuation");
        if (rpc.closed || failure?.kind === "timeout") {
          await this.#drop(false);
          rpc = await Promise.race([this.#connect(active.signal), stopped]);
          this.#phase = "running";
        }
      } else if (attempt.steers.length) {
        active.continuing = attempt.steers;
      } else {
        const answer = active.projection!.finish(response!);
        active.continuing = [];
        if (reason !== "end_turn") throw new Failure("protocol", `agy stopped without completing the prompt (${reason})`);
        return answer;
      }
      active.projection!.continuePrompt();
      const steers = active.continuing.map(entry => formatIncoming(entry.message, this.context.agent.id));
      payload = steers.length ? steers.join("\n\n") : "Continue from the interruption in this session.";
    }
  }

  /** Validate only the final stage. Corrections stay in the same ACP session and never replay earlier work. */
  async #deliver(active: ActiveTurn, prompt: string, final: boolean, stopped: Promise<never>): Promise<string> {
    const { sessionId, outputSchema, schemaMode, model } = this.state;
    if (!sessionId || !model) throw new Failure("protocol", "ACP session was not initialized");
    const contract = final && outputSchema !== undefined ? validator(outputSchema) : undefined;
    let input = contract ? `${prompt}\n\nReturn only JSON matching this schema:\n${JSON.stringify(outputSchema)}` : prompt;
    for (let attempt = 0; ; attempt++) {
      active.signal.throwIfAborted();
      const rpc = this.#rpc;
      if (!rpc) throw new Failure("process_exit", "agy transport closed");
      active.projection = new Projection(active.turn, model, "antigravity", this.env.OMP_AGY_IRC_TOKEN);
      if (attempt > 0) this.#record(active.turn, { from: "user", operator: true, text: input });
      const output = await this.#runPrompts(active, rpc, sessionId, input, stopped);
      if (!contract) return output;
      let reason = "not valid JSON";
      try {
        const result = contract.validate(JSON.parse(output));
        if (result.valid) return output;
        reason = result.errors.map(error => error.error).join("; ");
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw new Failure("configuration", "Could not validate outputSchema");
      }
      if (attempt === 3) {
        if (schemaMode === "strict") throw new Failure("protocol", `outputSchema validation failed: ${reason}`);
        return `Warning: outputSchema validation failed (${reason}).\n${output}`;
      }
      input = `Correct your final JSON only; do not repeat the work. Validation failed: ${reason}`;
    }
  }

  /** A run serializes its remaining stages, checkpointing each confirmed response before the next prompt. */
  async run(assignment: string | Incoming, turn: RunTurn): Promise<string> {
    if (this.#ended || this.#active) throw new Failure("cancelled", "agent cannot accept a new turn");
    clearTimeout(this.#timer);
    if (turn.signal.aborted) throw new Failure("cancelled", "turn aborted");
    const runtime = this.state.origin === "task" ? this.settings.get?.("task.maxRuntimeMs") : undefined;
    const deadlines = [this.config.turnTimeoutMs, typeof runtime === "number" ? runtime : 0].filter(ms => ms > 0);
    const limit = deadlines.length ? AbortSignal.timeout(Math.min(...deadlines)) : undefined;
    const signals = [turn.signal, this.#lifetime.signal];
    if (limit) signals.splice(1, 0, limit);
    const signal = AbortSignal.any(signals);
    const stopped = Promise.withResolvers<never>();
    const abort = () => stopped.reject(new Failure(limit?.aborted ? "timeout" : "cancelled", "turn ended before completion"));
    signal.addEventListener("abort", abort, { once: true });
    const settled = Promise.withResolvers<void>();
    const active: ActiveTurn = { turn, signal, settled: settled.promise, continuing: [] };
    this.#active = active;
    if (typeof assignment !== "string") this.#record(turn, assignment);
    try {
      await Promise.race([this.#connect(signal), stopped.promise]);
      this.#phase = "running";
      const plan = typeof assignment === "string" ? this.state.prompts : undefined;
      const start = this.state.completed ?? 0;
      const pending = plan && start < plan.length;
      const prompts = pending ? plan.slice(start) : [typeof assignment === "string" ? assignment : formatIncoming(assignment, this.context.agent.id)];
      let output = "";
      for (const [offset, prompt] of prompts.entries()) {
        const queued = this.#queue.splice(0);
        for (const entry of queued) if (!entry.recorded) this.#record(turn, entry.message);
        if (offset > 0 || typeof assignment === "string" && this.state.previousId) this.#record(turn, { from: "user", operator: true, text: prompt });
        const worktree = this.state.checkout && `# Working Tree\nYou are working in an isolated tree at ${this.state.checkout.path}. Never modify files outside this tree or in the original repository.`;
        const payload = [worktree, ...queued.map(entry => formatIncoming(entry.message, this.context.agent.id)), prompt].filter(Boolean).join("\n\n");
        const last = offset === prompts.length - 1;
        output = await this.#deliver(active, payload, pending === true && last, stopped.promise);
        if (pending) {
          this.state.completed = start + offset + 1;
          await this.store.save(this.state);
          if (!last) {
            turn.setActivity(`Step report ${this.state.completed}/${plan.length}: ${output.slice(0, 140)}`);
            try { await this.reportStep(output); }
            catch { this.context.ui.notify("Could not deliver the step report over IRC", "error"); }
          }
        }
      }
      this.#phase = "ready";
      return output;
    } catch (error) {
      if (turn.isShutdown()) this.#ended = true;
      await this.#drop(false);
      throw signal.aborted ? new Failure(limit?.aborted ? "timeout" : "cancelled", "turn ended before completion") : error;
    } finally {
      this.#active = undefined;
      if (this.#ended) this.onClosed();
      settled.resolve();
      signal.removeEventListener("abort", abort);
      if (this.canPark && this.config.idleMs > 0) {
        this.#timer = setTimeout(() => { void this.park().catch(() => this.context.ui.notify("agy idle transport cleanup failed", "error")); }, this.config.idleMs);
        this.#timer.unref();
      }
    }
  }

  async close(): Promise<void> {
    this.#ended = true;
    clearTimeout(this.#timer);
    this.#queue = [];
    this.#lifetime.abort();
    if (this.#active) await this.#active.settled;
    await this.#drop(true);
    this.onClosed();
    this.#phase = "closed";
  }
}
