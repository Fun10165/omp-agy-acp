import { readFileSync, readdirSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Failure, isMentionEffort, object, targetId, text, type TargetConfig } from "./config.ts";
import type { DelegationTarget } from "./host.ts";

const recoveryFile = /^[\da-f-]{36}\.json$/;
const combinedModelId = /^(.+)-(low|medium|high|xhigh)$/;

/** Split a legacy combined `<model>-<effort>` ID into the advertised base model ID. */
function canonicalModelId(id: string): { id: string; effort?: string } {
  const combined = id.match(combinedModelId);
  return combined ? { id: combined[1]!, effort: combined[2]! } : { id };
}

function displayName(id: string, name?: string): string {
  const label = name && name !== id ? name : id.split(/[_.\/-]+/).map(part => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
  return label + " · Antigravity";
}


export interface RecordState {
  key: string; cwd: string; name: string; model?: string; effort?: string; task: string;
  ompId?: string; previousId?: string; previousIds?: string[]; sessionId?: string;
  origin?: "task" | "operator";
  prompts?: string[]; completed?: number; outputSchema?: object | boolean; schemaMode?: "strict" | "permissive";
  checkout?: { name: string; path: string };
  /** Legacy records lack this flag. New attempts become candidates after ACP confirms the selection. */
  configured?: boolean;
}

/** Each logical agent has a separate atomic record. Callers hold the sole in-process owner lease. */
export class Store {
  readonly #catalog = new Map<string, TargetConfig>();
  #configured: readonly TargetConfig[] = [];
  #targets?: DelegationTarget[];
  #pending = Promise.resolve();
  constructor(private readonly root: string) {}

  /** Load once at registration, never on a completion keystroke. Import only IDs and efforts from old records. */
  delegationTargets(configured: readonly TargetConfig[]): () => readonly DelegationTarget[] {
    this.#configured = configured;
    let files: string[] = [];
    try { files = readdirSync(this.root); }
    catch (error) { if (object(error).code !== "ENOENT") throw error; }
    for (const file of files) {
      if (!recoveryFile.test(file)) continue;
      const record = this.#readMetadata(file);
      const raw = text(record.model);
      if (!raw || !text(record.sessionId) || record.configured === false) continue;
      const { id, effort: suffix } = canonicalModelId(raw);
      if (!targetId.test(id) || (suffix !== undefined && record.effort !== undefined && record.effort !== suffix)) continue;
      const effort = suffix ?? record.effort;
      if (!isMentionEffort(effort)) continue;
      this.#addEffort(id, [effort]);
    }
    if (files.includes("catalog.json")) {
      const saved = this.#readMetadata("catalog.json");
      if (saved.version === 1 && Array.isArray(saved.models)) {
        for (const value of saved.models) {
          const {id: raw, name, efforts} = object(value);
          if (typeof raw !== "string" || !targetId.test(raw)) continue;
          const { id, effort: suffix } = canonicalModelId(raw);
          if (!targetId.test(id)) continue;
          const listed = Array.isArray(efforts) ? efforts.filter(isMentionEffort) : [];
          if (suffix) this.#addEffort(id, [suffix, ...listed]);
          else this.#remember({ id, name: text(name), efforts: Array.isArray(efforts) ? listed : undefined });
        }
      }
    }
    this.#refreshTargets();
    return () => this.#targets!;
  }

  #readMetadata(file: string) {
    try { return object(JSON.parse(readFileSync(join(this.root, file), "utf8"))); }
    catch (error) {
      if (error instanceof SyntaxError || object(error).code === "ENOENT") return {};
      throw error;
    }
  }

  #addEffort(id: string, efforts: readonly string[]): void {
    const prior = this.#catalog.get(id);
    const known = prior?.efforts ?? [];
    const merged = [...new Set([...known, ...efforts])];
    if (merged.length !== known.length || !prior) this.#catalog.set(id, { ...prior, id, efforts: merged });
  }

  #remember(target: TargetConfig): void {
    if (!targetId.test(target.id)) return;
    const prior = this.#catalog.get(target.id);
    this.#catalog.set(target.id, {id: target.id, name: target.name ?? prior?.name,
      efforts: target.efforts?.filter(isMentionEffort) ?? prior?.efforts});
  }

  #refreshTargets(): void {
    const all = new Map(this.#catalog);
    for (const target of this.#configured) all.set(target.id, {...all.get(target.id), ...target});
    const reserved = new Set(this.#configured.flatMap(target => target.aliases ?? []));
    const entries = [...all.values()].map(entry => {
      const alias = entry.id.split(/[./_-]/).at(-1);
      const inferred = entry.aliases === undefined && alias && alias !== entry.id && /^[a-zA-Z][\w-]*$/.test(alias) && !reserved.has(alias) ? alias : undefined;
      return {entry, inferred};
    });
    const counts = new Map<string, number>();
    for (const {inferred} of entries) if (inferred) counts.set(inferred, (counts.get(inferred) ?? 0) + 1);
    this.#targets = entries.map(({entry: {id, name, aliases, efforts}, inferred}) => ({
      id, name: displayName(id, name), efforts,
      aliases: aliases ?? (inferred && counts.get(inferred) === 1 ? [inferred] : []),
    }));
  }

  /** Serialize snapshots from concurrent ACP sessions. Only advertised metadata goes to disk. */
  async updateCatalog(models: TargetConfig[]): Promise<void> {
    if (!models.length) return;
    if (!this.#targets) this.delegationTargets([]);
    for (const target of models) {
      const { id, effort: suffix } = canonicalModelId(target.id);
      if (!targetId.test(id)) continue;
      if (suffix) this.#addEffort(id, [suffix, ...(target.efforts ?? [])]);
      else this.#remember(target);
    }
    this.#refreshTargets();
    const write = () => this.#saveJson("catalog.json", {version: 1, models: [...this.#catalog.values()]});
    this.#pending = this.#pending.then(write, write);
    await this.#pending;
  }


  async save(state: RecordState): Promise<void> {
    await this.#saveJson(state.key + ".json", state);
  }

  /** Remove a failed reservation only before it has acquired an ACP identity. */
  async discardReservation(state: RecordState): Promise<void> {
    if (state.sessionId) throw new Failure("configuration", "cannot discard an opened ACP session");
    await unlink(join(this.root, state.key + ".json"));
  }

  async #saveJson(file: string, state: unknown): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const path = join(this.root, file);
    const temporary = `${path}.${crypto.randomUUID()}.partial`;
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  }

  /** The parent directory exists after save. Audit records contain IDs and decisions only. */
  async auditPermission(state: RecordState, entry: { toolCallId?: string; decision: string }): Promise<void> {
    try {
      await appendFile(join(this.root, `${state.key}.permissions.jsonl`),
        `${JSON.stringify({ ompId: state.ompId, sessionId: state.sessionId, ...entry, timestamp: Date.now() })}\n`, { mode: 0o600 });
    } catch { throw new Failure("configuration", "permission audit could not be written"); }
  }

  async find(id: string, cwd: string): Promise<RecordState> {
    let files: string[];
    try { files = await readdir(this.root); }
    catch (error) {
      if (object(error).code !== "ENOENT") throw error;
      throw new Failure("configuration", "no saved agy sessions");
    }
    const matches: RecordState[] = [];
    for (const file of files) {
      if (!recoveryFile.test(file)) continue;
      const state = JSON.parse(await readFile(join(this.root, file), "utf8")) as RecordState;
      if (`${state.key}.json` !== file) continue;
      if (state.cwd === cwd && text(state.sessionId) && [state.key, state.ompId, state.previousId, ...state.previousIds ?? []].includes(id)) matches.push(state);
    }
    const direct = matches.find(state => state.key === id);
    if (direct) return direct;
    if (matches.length === 1) return matches[0];
    throw new Failure("configuration", matches.length ? "ambiguous OMP ID; use the recovery key" : "no matching agy session in this workspace");
  }
}
