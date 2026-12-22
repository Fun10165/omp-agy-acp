import { configuration, Failure, type Fields } from "./config.ts";
import { Conversation } from "./conversation.ts";
import { observeTurn, type Dispatch, type Reservation } from "./dispatch.ts";
import { applyCheckout, createCheckout, discardCheckout, isolationBackend, TurnPool } from "./execution.ts";
import type { Context, HostApi, Incoming, RunTurn, Started } from "./host.ts";
import { IrcEndpoint } from "./irc.ts";
import { checkSpawn, resolveIrcSettings, type IrcSettings } from "./omp-settings.ts";
import { Store, type RecordState } from "./store.ts";
import { registerTask } from "./task.ts";

type Active = { session: Conversation; handle: Started; generation?: number };

/** Own the agent leases and the task concurrency pool for one extension instance. */
export default function activate(host: HostApi, resolveSettings: (context: Context) => Promise<IrcSettings> = resolveIrcSettings): void {
  const config = configuration(process.env);
  const store = new Store(config.stateDir);
  const pool = new TurnPool();
  const idle = new Set<Conversation>();
  const active = new Map<string, Active>();
  const starting = new Set<string>();
  let endpoint: IrcEndpoint | undefined;
  let unsubscribe: (() => void) | undefined;
  let epoch = 0;

  const retire = async (item: Active) => {
    await Promise.all([item.session.close(), item.handle.close()]);
  };

  /** A reservation owns a registration but cannot execute until committed. Closing invalidates late callbacks. */
  async function reserve(state: RecordState, first: string, context: Context, settings: IrcSettings, isolated: boolean, signal?: AbortSignal): Promise<Reservation> {
    signal?.throwIfAborted();
    if (!context.startAgent) throw new Failure("configuration", "this OMP session does not provide startAgent");
    if (starting.has(state.key) || [...active.values()].some(item => item.session.state.key === state.key)) {
      throw new Failure("configuration", "this agy conversation already has a live owner");
    }
    const generation = epoch;
    starting.add(state.key);
    const gate = Promise.withResolvers<Conversation>();
    void gate.promise.catch(() => {});
    let publish: ((id: string, delta: Fields) => void) | undefined;
    const run = async (input: string | Incoming, turn: RunTurn) => {
      const session = await gate.promise;
      idle.delete(session);
      const id = state.ompId!;
      const report = publish;
      publish = undefined; // A follow-up belongs to a new host job, not the original tool call.
      try {
        const answer = await pool.run(settings, turn.signal, async () => {
          report?.(id, { status: "running" });
          const observed = report ? observeTurn(turn, delta => report(id, delta)) : turn;
          const output = await session.run(input, observed);
          if (state.checkout && !turn.signal.aborted) await applyCheckout(state, settings);
          return output;
        });
        report?.(id, { status: "completed" });
        return answer;
      } catch (error) {
        const provider = state.model ? `antigravity/${state.model}` : "antigravity";
        const reason = `[${provider}] ${error instanceof Error ? error.message : String(error)}`;
        report?.(id, { status: turn.signal.aborted ? "aborted" : "failed", error: reason });
        throw new Error(reason, { cause: error });
      } finally {
        if (!turn.signal.aborted && active.get(id)?.session === session && session.canPark) {
          idle.add(session);
          const max = settings.get?.("task.maxIdleAgents");
          while (typeof max === "number" && max > 0 && idle.size > max) {
            const oldest = idle.values().next().value!;
            idle.delete(oldest);
            void oldest.park().catch(() => context.ui.notify("agy idle transport cleanup failed", "error"));
          }
        }
      }
    };
    let handle: Started | undefined;
    let session: Conversation | undefined;
    let saved = false;
    const rollback = async () => {
      gate.reject(new Failure("cancelled", "task registration rolled back"));
      try { await Promise.all([session?.close(), handle?.close()]); }
      finally {
        await Promise.all([isolated ? discardCheckout(state, settings) : undefined,
          saved && !state.sessionId ? store.discardReservation(state) : undefined]);
      }
    };
    try {
      const registry = host.pi.AgentRegistry.global();
      unsubscribe ??= registry.onChange(event => {
        const item = active.get(event.ref.id);
        if (item && item.generation === event.ref.generation && (event.type === "removed" || ["aborted", "parked"].includes(event.ref.status))) {
          endpoint?.revoke(event.ref.id);
          void item.session.close().catch(() => context.ui.notify("agy transport cleanup failed", "error"));
        }
      });
      if (isolated) await createCheckout(state, settings);
      signal?.throwIfAborted();
      if (generation !== epoch) throw new Failure("cancelled", "session ended during task registration");
      handle = await context.startAgent({
        name: state.name, agent: "agy", description: state.model ? `Antigravity · ${state.model}` : "Antigravity", task: state.task,
        model: state.model ? `antigravity/${state.model}` : "antigravity", recordOperatorMessages: false,
        async onMessage(message) {
          const owner = await gate.promise;
          if (!owner.steer(message)) owner.enqueue(message);
        },
        onFollowUp: run,
      }, turn => run(first, turn));
      const { id, jobId } = handle;
      const env = { ...process.env };
      delete env.OMP_AGY_IRC_URL;
      delete env.OMP_AGY_IRC_AGENT;
      delete env.OMP_AGY_IRC_TOKEN;
      if (settings.peerMessaging()) {
        endpoint ??= new IrcEndpoint(host, config.ircPort);
        Object.assign(env, endpoint.bind(id, context, settings));
      }
      const conversation = session = new Conversation(state, config, context, store, env, () => {
        if (active.get(id)?.session !== conversation) return;
        endpoint?.revoke(id);
        active.delete(id);
        idle.delete(conversation);
      }, settings, async output => { await endpoint?.report(id, output); });
      state.previousIds = [...new Set([...state.previousIds ?? [], state.previousId, state.ompId].filter((s): s is string => !!s))];
      state.previousId = state.ompId;
      state.ompId = id;
      active.set(id, { handle, session, generation: registry.get(id)?.generation });
      try { await store.save(state); saved = true; }
      catch { throw new Failure("configuration", "cannot persist the agy session record"); }
      signal?.throwIfAborted();
      if (generation !== epoch) throw new Failure("cancelled", "session ended during task registration");
      return { id, jobId, recoveryKey: state.key, previousId: state.previousId, rollback,
        commit(report) { publish = report; gate.resolve(conversation); } };
    } catch (error) {
      await rollback();
      throw error;
    } finally { starting.delete(state.key); }
  }

  /** A session switch changes ownership; do not carry the old session's authority into the new one. */
  const cleanup = async () => {
    epoch++;
    const saved = endpoint;
    unsubscribe?.();
    unsubscribe = undefined;
    endpoint = undefined;
    const result = await Promise.allSettled([...active.values()].map(retire));
    if (saved) await saved.close();
    if (result.some(item => item.status === "rejected")) throw new Failure("process_exit", "one or more agy connections failed to close");
  };
  host.on("session_shutdown", cleanup);
  host.on("session_switch", cleanup);
  const dispatch: Dispatch = { config, settings: resolveSettings,
    reserve: (job, context, settings, signal) => reserve(job.state, job.state.prompts![0], context, settings, job.isolated, signal) };
  registerTask(host, dispatch, () => {
    if (!host.registerDelegationMentionSource && !host.pi.registerDelegationMentionSource) return;
    const source = { id: "agy", list: store.delegationTargets(config.delegationTargets) };
    if (host.registerDelegationMentionSource) host.registerDelegationMentionSource(source);
    else host.pi.registerDelegationMentionSource?.(source);
  });
  host.registerCommand("agy-acp", {
    description: "Start, resume, or close a native Antigravity external agent",
    async handler(args, ctx) {
      const match = /^start\s+(\S+)\s+(\S+)\s+(\S+)\s+([\s\S]+)$/.exec(args.trim());
      const control = /^(resume|close)\s+(\S+)(?:\s+([\s\S]+))?$/.exec(args.trim());
      if (!match && (!control || control[1] === "close" && control[3])) throw new Failure("configuration", "usage: /agy-acp start NAME MODEL EFFORT TASK | /agy-acp resume ID [MESSAGE] | /agy-acp close ID");
      if (control?.[1] === "close") {
        const item = active.get(control[2]);
        if (!item) throw new Failure("configuration", "no active agy agent with that ID");
        await retire(item);
        ctx.ui.notify(JSON.stringify({ id: control[2], status: "closed" }), "info");
        return;
      }
      const settings = await resolveSettings(ctx);
      checkSpawn(ctx, settings, dispatch.spawns?.());
      const state: RecordState = match ? { key: crypto.randomUUID(), cwd: ctx.cwd, name: match[1], model: match[2],
        effort: match[3], task: match[4], configured: false, origin: "operator" } : await store.find(control![2], ctx.cwd);
      if (state.checkout) isolationBackend(settings);
      const next = state.prompts?.[state.completed ?? 0];
      const message = control?.[3];
      if (message && next && state.prompts) state.prompts[state.completed ?? 0] = `${next}\n\n${message}`;
      const first = match ? state.task : message ?? next ?? `Resume the saved assignment:\n\n${state.task}\n\nCheck the conversation history. Report outstanding work without repeating completed actions.`;
      const registration = await reserve(state, first, ctx, settings, false);
      registration.commit();
      ctx.ui.notify(JSON.stringify(registration), "info");
    },
  });
}
