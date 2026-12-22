import type { Fields } from "./config.ts";
import type { Zod } from "./tool-schema.ts";

export interface RunTurn {
  signal: AbortSignal;
  isShutdown(): boolean;
  append(messages: Fields | Fields[]): void;
  setActivity(description: string): void;
  setContextUsage?(usage: { used: number; size: number }): void;
}

export interface Incoming { from: string; text: string; operator?: true; broadcast?: true }
export interface Registry {
  get(id: string): Ref | undefined;
  listVisibleTo(id: string): Ref[];
  onChange(listener: (event: { type: string; ref: Ref }) => void): () => void;
}
export interface Ref {
  id: string; generation: number; kind: string; parentId?: string; status: string; displayName: string; runsElsewhere?: true;
  session?: Fields & {
    sessionManager?: Context["sessionManager"];
    extensionRunner?: { emitBeforeSubagentSpawn?(event: Fields, signal?: AbortSignal): Promise<{
      model?: string | string[]; block?: boolean; reason?: string; note?: string;
    } | undefined> };
    getToolByName?(name: string): unknown;
  } | null;
}
export interface Started { id: string; jobId: string; close(): Promise<void> }
export interface Spec {
  name: string; agent: string; description: string; task: string; model: string;
  recordOperatorMessages: boolean;
  onMessage(message: Incoming): void | Promise<void>;
  onFollowUp(message: Incoming, turn: RunTurn): Promise<string>;
}
export interface ToolResult { content: Fields[]; details?: Fields; isError?: boolean }
export type ToolUpdate = (result: ToolResult) => void;
export interface DelegationTarget { id: string; name: string; aliases?: string[]; efforts?: string[] }
export interface DelegationSource { id: string; list(): readonly DelegationTarget[] }
export interface DelegationBinding { sourceId: string; model: string; effort?: string; speed?: string }

export interface Context {
  resolveDelegationMention?(agent: string): DelegationBinding | undefined | Promise<DelegationBinding | undefined>;
  cwd: string;
  hasUI: boolean;
  agent: { id: string; kind?: "main" | "sub"; depth?: number; name?: string };
  model?: { provider: string; id: string };
  sessionModes?: { getState(): { plan: { status: "inactive" | "active" } } };
  invokeTool?(params: Fields, options?: { signal?: AbortSignal; onUpdate?: ToolUpdate }): Promise<ToolResult>;
  ui: {
    approve?(prompt: { full: string; compact: string }, options: { signal: AbortSignal }): Promise<unknown>;
    select(title: string, options: string[], control: { signal: AbortSignal }): Promise<string | undefined>;
    notify(message: string, type?: "info" | "error"): void;
  };
  sessionManager: { getSessionFile(): string | undefined | null };
  startAgent?(spec: Spec, run: (turn: RunTurn) => Promise<string>): Promise<Started>;
}
export interface NativeWrite {
  execute(id: string, args: { path: string; content: string }): Promise<{ isError?: boolean; content: Fields[]; details?: Fields }>;
}
export interface ToolInfoLike {
  name: string;
  description?: string;
  parameters?: unknown;
  sourceInfo?: { source?: string };
}

export interface HostApi {
  pi: { AgentRegistry: { global(): Registry }; WriteTool: new (session: Fields) => NativeWrite; settings: unknown;
    registerDelegationMentionSource?(source: DelegationSource): void };
  registerDelegationMentionSource?(source: DelegationSource): void;
  registerCommand(name: string, command: { description: string; handler(args: string, context: Context): Promise<void> }): void;
  on(event: "session_start" | "session_shutdown" | "session_switch", handler: (event?: unknown, ctx?: Context) => Promise<void> | void): void;
  getAllTools?(): ToolInfoLike[];
  zod: Zod;
  registerTool(tool: {
    name: string; label: string; description: string; parameters: unknown; approval: string;
    loadMode?: "essential"; strict?: false;
    execute(id: string, params: Fields, signal: AbortSignal | undefined, update: ToolUpdate | undefined, context: Context): Promise<ToolResult>;
  }): void;
}
