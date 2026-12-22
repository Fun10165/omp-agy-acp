import { isDeepStrictEqual } from "node:util";
import { object, text, type Config, type Fields } from "./config.ts";
import type { Context, RunTurn } from "./host.ts";

export interface PermissionDecision {
  response: Fields;
  toolCallId?: string;
  decision: "approved" | "denied" | "timed out" | "cancelled";
  selection?: string;
}

const labels = { allow_once: "Allow once", allow_always: "Always allow", reject_once: "Deny once", reject_always: "Always deny" };
type Choice = keyof typeof labels;

/** An approved task may authorize one invocation only. Persistent options require an explicit operator selection. */
export async function permission(config: Config, context: Context, turn: RunTurn, params: Fields, delegated: boolean): Promise<PermissionDecision> {
  const call = object(params.toolCall);
  const options = new Map<Choice, string>();
  for (const raw of Array.isArray(params.options) ? params.options : []) {
    const { kind, optionId } = object(raw);
    if (typeof kind === "string" && Object.hasOwn(labels, kind) && typeof optionId === "string" && optionId) options.set(kind as Choice, optionId);
  }
  const label = text(call.title) ?? text(call.name) ?? "agy tool";
  const timeout = config.permissionMs > 0 ? AbortSignal.timeout(config.permissionMs) : undefined;
  const signal = timeout ? AbortSignal.any([turn.signal, timeout]) : turn.signal;
  const inherited = delegated && config.permissionMode === "inherit" && !config.headlessAllow.length;
  let choice: Choice | undefined;
  if (!signal.aborted && inherited && options.has("allow_once")) choice = "allow_once";
  else if (!signal.aborted && config.permissionMode !== "policy" && context.hasUI && options.size) {
    const description = `${label}\n${JSON.stringify(call.rawInput ?? call.content ?? {})}`;
    const ended = Promise.withResolvers<undefined>();
    const onAbort = () => ended.resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const available = [...options.keys()];
      if (!options.has("allow_always") && !options.has("reject_always") && context.ui.approve) {
        const answer = await Promise.race([context.ui.approve({ full: description, compact: label }, { signal }), ended.promise]);
        choice = answer === "once" ? "allow_once" : "reject_once";
      } else {
        const answer = await Promise.race([context.ui.select(description, [...available.map(k => labels[k]), "Cancel"], { signal }), ended.promise]);
        choice = available.find(k => labels[k] === answer);
      }
    } catch { choice = undefined; }
    finally { signal.removeEventListener("abort", onAbort); }
  } else if (!signal.aborted) {
    const matched = config.headlessAllow.some(rule => rule.kind === call.kind && isDeepStrictEqual(rule.input, call.rawInput));
    choice = matched ? "allow_once" : "reject_once";
  }
  const optionId = !signal.aborted && choice ? options.get(choice) : undefined;
  const status = turn.signal.aborted ? "cancelled" : timeout?.aborted ? "timed out" : optionId && choice?.startsWith("allow_") ? "approved" : "denied";
  if (!turn.signal.aborted) turn.setActivity(`Permission ${status} · ${label}`);
  return { decision: status, toolCallId: text(call.toolCallId), selection: optionId ? choice : undefined,
    response: optionId ? { outcome: { outcome: "selected", optionId } } : { outcome: { outcome: "cancelled" } } };
}
