import { object, text, type Fields } from "./config.ts";
import type { RunTurn } from "./host.ts";

interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } }
interface Tool { id: string; name: string; arguments: Fields; status?: string; output?: unknown; content?: unknown; announced: boolean }
const amount = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

/** Project complete ACP blocks exactly once. The turn total is attached to one assistant row. */
export class Projection {
  #messageId?: string;
  #text = "";
  #thinking = "";
  #answer = "";
  #toolCalls = new Map<string, Tool>();
  #activeTools = new Set<string>();
  #unannounced: Tool[] = [];
  #outcomes = new Set<string>();
  #context?: number;

  constructor(private turn: RunTurn, private model: string, private provider: string, private secret?: string) {}

  /** True while any tool in the current prompt is pending or executing. */
  get hasActiveTools(): boolean { return this.#activeTools.size > 0; }

  #redact(value: string): string {
    return this.secret ? value.replaceAll(this.secret, "[redacted IRC credential]") : value;
  }

  #assistant(content: Fields[], usage?: Usage): void {
    const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    this.turn.append({ role: "assistant", content, api: "antigravity-acp", provider: this.provider, model: this.model,
      usage: usage ?? empty, stopReason: content.some(item => item.type === "toolCall") ? "toolUse" : "stop", timestamp: Date.now() });
  }

  #emit(usage?: Usage): void {
    const content: Fields[] = [];
    if (this.#thinking) content.push({ type: "thinking", thinking: this.#redact(this.#thinking) });
    if (this.#text) content.push({ type: "text", text: this.#redact(this.#text) });
    for (const tool of this.#unannounced) {
      tool.announced = true;
      const args = JSON.parse(this.#redact(JSON.stringify(tool.arguments))) as Fields;
      content.push({ type: "toolCall", id: this.#redact(tool.id), name: this.#redact(tool.name), arguments: args });
    }
    if (content.length || usage) this.#assistant(content, usage);
    this.#text = "";
    this.#thinking = "";
    const pending = this.#unannounced;
    this.#unannounced = [];
    for (const tool of pending) this.#finishTool(tool);
  }

  #finishTool(tool: Tool): void {
    if (!tool.announced || !tool.status || !["completed", "failed"].includes(tool.status) || this.#outcomes.has(tool.id)) return;
    this.#outcomes.add(tool.id);
    const items = Array.isArray(tool.content) ? tool.content.map(object) : [];
    const content = items.flatMap(item => {
      if (item.type === "content" && object(item.content).type === "text") return [object(item.content)];
      if (item.type === "diff") return [{ type: "text", text: JSON.stringify(item) }];
      if (item.type === "text") return [item];
      return [];
    });
    if (content.length === 0 && tool.output !== undefined) content.push({ type: "text", text: typeof tool.output === "string" ? tool.output : JSON.stringify(tool.output) });
    const safeContent = JSON.parse(this.#redact(JSON.stringify(content))) as Fields[];
    this.turn.append({ role: "toolResult", toolCallId: this.#redact(tool.id), toolName: this.#redact(tool.name), content: safeContent, isError: tool.status === "failed", timestamp: Date.now() });
  }

  /** Ignore unsupported update types. Identity and event ordering are checked by the ACP connection owner. */
  update(update: Fields): void {
    if (this.turn.signal.aborted) return;
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const value = text(object(update.content).text);
        if (!value) return;
        const id = text(update.messageId);
        if (this.#unannounced.length || (id && this.#messageId && id !== this.#messageId && update.sessionUpdate === "agent_message_chunk" && this.#text)) this.#emit();
        if (update.sessionUpdate === "agent_message_chunk") {
          if (id && this.#messageId && id !== this.#messageId) this.#answer = "";
          this.#messageId = id;
          this.#text += value;
          this.#answer += value;
          const last = this.#text.trimEnd().split("\n").at(-1);
          if (last) this.turn.setActivity(this.#redact(last).slice(0, 140));
        } else {
          this.#thinking += value;
          this.turn.setActivity("Thinking");
        }
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        if (update.sessionUpdate === "tool_call") this.#answer = "";
        const id = text(update.toolCallId);
        if (!id || this.#outcomes.has(id)) return;
        const existing = this.#toolCalls.get(id);
        const tool = existing ?? { id, name: text(update.name) ?? text(update.title) ?? text(update.kind) ?? "agy_tool", arguments: {}, announced: false };
        if (!existing) { this.#toolCalls.set(id, tool); this.#unannounced.push(tool); }
        if (typeof update.name === "string" && !tool.announced) tool.name = update.name;
        if (update.rawInput !== undefined && !tool.announced) tool.arguments = object(update.rawInput);
        if (typeof update.status === "string") tool.status = update.status;
        if (update.rawOutput !== undefined) tool.output = update.rawOutput;
        if (update.content !== undefined) tool.content = update.content;
        this.turn.setActivity(`${tool.name} · ${tool.status ?? "pending"}`);
        if (tool.status === "completed" || tool.status === "failed") {
          this.#activeTools.delete(id);
          this.#emit();
        } else if (tool.status === undefined || tool.status === "pending" || tool.status === "in_progress") {
          this.#activeTools.add(id);
        }
        this.#finishTool(tool);
        return;
      }
      case "plan": {
        const items = Array.isArray(update.entries) ? update.entries.map(object) : [];
        const active = items.find(item => item.status === "in_progress") ?? items.find(item => item.status === "pending");
        if (active && text(active.content)) this.turn.setActivity(`Plan · ${active.content}`);
        return;
      }
      case "usage_update": {
        const { used, size } = update;
        if (typeof used !== "number" || !Number.isSafeInteger(used) || used < 0) return;
        this.#context = used;
        if (typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
          this.turn.setContextUsage?.({ used, size });
          this.turn.setActivity(`Context · ${used} / ${size} tokens`);
        } else {
          this.turn.setActivity(`Context · ${used} tokens`);
        }
        return;
      }
    }
  }

  /** Publish buffered transcript content before an incoming user message. */
  flush(): void { this.#emit(); }

  /** Retain the interrupted content in the transcript. The ACP session owns its history. */
  continuePrompt(): void {
    this.#emit();
    this.#answer = "";
    this.#messageId = undefined;
    this.#activeTools.clear();
    this.#toolCalls.clear();
    this.#outcomes.clear();
  }

  finish(response: Fields): string {
    const data = object(response.usage);
    const input = amount(data.inputTokens ?? data.input_tokens);
    const output = amount(data.outputTokens ?? data.output_tokens) + amount(data.thoughtTokens ?? data.thinking_tokens);
    const cacheRead = amount(data.cachedReadTokens ?? data.cache_read_tokens);
    const cacheWrite = amount(data.cachedWriteTokens ?? data.cache_write_tokens);
    const usage = response.usage === undefined ? undefined : { input: Math.max(0, input - cacheRead), output, cacheRead, cacheWrite,
      totalTokens: amount(data.totalTokens ?? data.total_tokens) || input + output + cacheWrite,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    this.#emit(usage);
    if (usage) this.turn.setActivity(`Turn · ${usage.totalTokens} tokens`);
    else if (this.#context !== undefined) this.turn.setActivity(`Context · ${this.#context} tokens`);
    return this.#redact(this.#answer).trim();
  }
}
