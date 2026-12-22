import { timingSafeEqual } from "node:crypto";
import { Failure, object, text, type Fields } from "./config.ts";
import type { Context, HostApi, Ref } from "./host.ts";
import type { IrcSettings } from "./omp-settings.ts";

const route = /^[\p{L}\p{N}_~-]+(?:\.[\p{L}\p{N}_~-]+)*$/u;
type Lease = { token: Buffer; ref: Ref; context: Context; settings: IrcSettings };

/** A lease grants a single registered generation only the local IRC coordination surface. */
export class IrcEndpoint {
  readonly url: string;
  #server: Bun.Server<undefined>;
  #leases = new Map<string, Lease>();

  constructor(private readonly host: HostApi, port: number) {
    try {
      this.#server = Bun.serve({ hostname: "127.0.0.1", port, maxRequestBodySize: 16_384, fetch: request => this.#handle(request) });
    } catch { throw new Failure("configuration", "cannot bind the loopback IRC endpoint"); }
    this.url = this.#server.url.origin;
  }

  bind(id: string, context: Context, settings: IrcSettings): NodeJS.ProcessEnv {
    if (!settings.peerMessaging()) throw new Failure("configuration", "OMP peer messaging is disabled (task.peerMessaging)");
    const ref = this.host.pi.AgentRegistry.global().get(id);
    if (ref?.runsElsewhere !== true || ref.parentId !== context.agent.id) throw new Failure("protocol", "external agent registration unavailable");
    if (this.#leases.has(id)) throw new Failure("protocol", "external agent already has an IRC lease");
    const token = Buffer.from(crypto.randomUUID() + crypto.randomUUID());
    this.#leases.set(id, { token, ref, context, settings });
    return { OMP_AGY_IRC_URL: this.url, OMP_AGY_IRC_AGENT: id, OMP_AGY_IRC_TOKEN: token.toString() };
  }

  revoke(id: string): void { this.#leases.delete(id); }
  async close(): Promise<void> { this.#leases.clear(); await this.#server.stop(true); }

  /** Keep step reports on OMP's progress path; a report never masquerades as a final answer. */
  async report(id: string, output: string): Promise<void> {
    const lease = this.#leases.get(id);
    if (!lease || !lease.settings.peerMessaging() || !output.trim()) return;
    const parent = lease.context.agent.id;
    if (!route.test(parent) || /^\d+$/.test(parent) || !this.#valid(lease)) throw new Failure("protocol", "invalid IRC route");
    const result = await this.#writer(lease).execute(crypto.randomUUID(), { path: `agent://${parent}?progress`,
      content: `Finished a step; the next one is underway and the final result follows. Report:\n\n${output}` });
    if (result.isError) throw new Failure("protocol", "native IRC rejected the step report");
  }

  #valid(lease: Lease): boolean {
    const ref = this.host.pi.AgentRegistry.global().get(lease.ref.id);
    return this.#leases.get(lease.ref.id) === lease && ref?.generation === lease.ref.generation &&
      ref.parentId === lease.context.agent.id && ["running", "idle"].includes(ref.status);
  }

  #writer(lease: Lease) {
    return new this.host.pi.WriteTool({ cwd: lease.context.cwd, hasUI: false, taskDepth: (lease.context.agent.depth ?? 0) + 1,
      settings: lease.settings.scope, agentRegistry: this.host.pi.AgentRegistry.global(), enableIrc: lease.settings.peerMessaging(),
      getAgentId: () => lease.ref.id, getSessionFile: () => lease.context.sessionManager.getSessionFile() ?? null, getSessionSpawns: () => null });
  }

  async #handle(request: Request): Promise<Response> {
    const json = (body: Fields, status = 200) => Response.json(body, { status, headers: { "cache-control": "no-store" } });
    if (request.method !== "POST" || new URL(request.url).pathname !== "/message") return json({ error: "unknown route" }, 404);
    const id = request.headers.get("x-omp-agent") ?? "";
    const lease = this.#leases.get(id);
    const supplied = Buffer.from(request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
    if (!lease || supplied.length !== lease.token.length || !timingSafeEqual(supplied, lease.token)) return json({ error: "invalid IRC credentials" }, 401);
    const registry = this.host.pi.AgentRegistry.global();
    if (!this.#valid(lease)) return json({ error: "stale agent generation" }, 409);
    let payload: Fields;
    try { payload = object(await request.json()); }
    catch { return json({ error: "invalid JSON" }, 400); }
    if (!this.#valid(lease)) return json({ error: "stale agent generation" }, 409);
    const enableIrc = lease.settings.peerMessaging();
    if (!enableIrc) return json({ error: "OMP peer messaging is disabled (task.peerMessaging)" }, 403);
    if (Object.keys(payload).some(key => !["operation", "to", "message", "replyTo"].includes(key))) return json({ error: "unrecognized request field" }, 400);
    if (payload.operation === "list_peers") {
      return json({ peers: registry.listVisibleTo(id).map(({ id, displayName, status }) => ({ id, displayName, status })) });
    }
    if (payload.operation !== "send_message" && payload.operation !== "reply") return json({ error: "unsupported operation" }, 400);
    const { to, message, replyTo } = payload;
    if (typeof to !== "string" || !route.test(to) || /^\d+$/.test(to) || /^peers$/i.test(to)) return json({ error: "recipient must be a local agent ID" }, 400);
    if (typeof message !== "string" || !message.trim()) return json({ error: "A non-empty message is required." }, 400);
    if (to === id) return json({ error: "Cannot send a message to yourself." }, 400);
    if (payload.operation === "reply" && (typeof replyTo !== "string" || !/^[\w-]{1,120}$/.test(replyTo))) return json({ error: "reply requires a valid replyTo" }, 400);
    if (payload.operation === "send_message" && replyTo !== undefined) return json({ error: "replyTo requires reply" }, 400);
    if (to !== "all" && !registry.get(to)) return json({ error: "unknown local recipient" }, 404);
    const messageId = crypto.randomUUID();
    const body = `[omp-agy-acp messageId=${messageId}${text(replyTo) ? ` replyTo=${replyTo}` : ""}]\n${message}`;
    // The only path this ToolSession ever executes is the verbatim, file-free agent:// branch.
    const writer = this.#writer(lease);
    try {
      const result = await writer.execute(messageId, { path: `agent://${to}`, content: body });
      const detail = object(result.details?.message);
      if (result.isError) return json({ error: to === "all" ? "Only the main agent can broadcast" : "native IRC rejected the delivery", messageId, receipts: detail.receipts ?? [] }, 422);
      return json({ messageId, ...(replyTo === undefined ? {} : { replyTo }), receipts: detail.receipts ?? [] });
    } catch { return json({ error: "native IRC is unavailable in this session" }, 403); }
  }
}
