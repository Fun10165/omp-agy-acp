import { efforts } from "./config.ts";
import { ceiling, type IrcSettings } from "./omp-settings.ts";
import type { RecordState } from "./store.ts";
import { Failure, object, text, type Fields, type TargetConfig } from "./config.ts";

type Selector = { id: string; currentValue?: string; values: Map<string, string | undefined> };
type Category = "model" | "thought_level";
const labels: Record<Category, readonly string[]> = {
  model: ["model"],
  thought_level: ["thinking level", "reasoning level", "thinking effort", "reasoning effort", "effort"],
};

function selector(state: Fields, category: Category, requested: string): Selector | undefined {
  const options = Array.isArray(state.configOptions) ? state.configOptions.map(object) : [];
  const selects = options.filter(option => option.type === "select" && text(option.id));
  const categorized = selects.filter(option => option.category === category);
  const matching = categorized.length ? categorized : selects.filter(option =>
    option.category === undefined && labels[category].includes(text(option.name)?.trim().toLowerCase() ?? ""));
  const candidates = matching.map(option => {
    const values = new Map<string, string | undefined>();
    for (const entry of Array.isArray(option.options) ? option.options.map(object) : []) {
      const choices = Array.isArray(entry.options) ? entry.options.map(object) : [entry];
      for (const choice of choices) if (typeof choice.value === "string") values.set(choice.value, text(choice.name));
    }
    return { id: option.id as string, currentValue: text(option.currentValue), values };
  });
  return candidates.find(option => option.values.has(requested) || option.currentValue === requested) ?? candidates[0];
}

/** Select only server-advertised values and confirm the server selected them before sending a prompt. */
export async function configureAcpSession(opened: Fields, sessionId: string, record: RecordState, settings: IrcSettings,
  setOption: (params: Fields) => Promise<Fields>, signal: AbortSignal): Promise<TargetConfig[]> {
  let state = opened;
  const advertised = new Map<string, TargetConfig>();
  for (const [category, label] of [["model", "model"], ["thought_level", "effort"]] as const) {
    signal.throwIfAborted();
    const desired = record[label];
    const option = selector(state, category, desired ?? "");
    let requested = desired ?? option?.currentValue;
    if (category === "model") requested ??= text(object(state.models).currentModelId);
    if (!option && category === "thought_level" && desired && ["lo", "med", "hi"].includes(desired)) {
      record.effort = undefined;
      continue;
    }
    if (!requested) {
      if (category === "thought_level" && !option) continue;
      throw new Failure("configuration", `agy did not advertise a current ${label}; configure an explicit value`);
    }
    if (category === "thought_level" && option && record.origin === "task") {
      const values = [...option.values.keys()];
      const rank = (s: string) => efforts.findIndex(v => v === s);
      const max = ceiling(settings, record.model!);
      const standard = values.filter(v => rank(v) >= 0).sort((a, b) => rank(a) - rank(b));
      if (["lo", "med", "hi"].includes(requested)) {
        if (!standard.length) throw new Failure("configuration", "agy has no standard effort levels");
        requested = standard[requested === "lo" ? 0 : requested === "med" ? (standard.length - 1) >> 1 : standard.length - 1];
      }
      if (max && (rank(requested) > rank(max) || rank(requested) < 0 && max !== "max")) {
        const allowed = standard.findLast(v => rank(v) <= rank(max));
        if (rank(requested) < 0 || !allowed) throw new Failure("configuration", "agy effort cannot satisfy task.maxEffort");
        requested = allowed;
      }
    }
    record[label] = requested;
    if (!option) {
      if (category === "model") {
        const models = object(state.models);
        if (models.currentModelId === requested) continue;
        if (Array.isArray(models.availableModels) && models.availableModels.some(entry => object(entry).modelId === requested)) {
          throw new Failure("configuration", "agy listed the requested model but did not advertise a model configuration selector");
        }
      }
      throw new Failure("configuration", `agy did not advertise a ${label} configuration selector`);
    }
    if (category === "model") {
      for (const [id, name] of option.values) advertised.set(id, { id, name });
    } else {
      // The effort selector belongs only to the model confirmed by the preceding step.
      const model = record.model!;
      advertised.set(model, { id: model, name: advertised.get(model)?.name, efforts: [...option.values.keys()] });
    }
    if (option.currentValue === requested) continue;
    if (!option.values.has(requested)) throw new Failure("configuration", `requested ${label} is not offered by agy in this session`);
    const updated = await setOption({ sessionId, configId: option.id, value: requested });
    if (selector(updated, category, requested)?.currentValue !== requested) {
      throw new Failure("protocol", `agy did not confirm the requested ${label}`);
    }
    state = updated;
  }
  return [...advertised.values()];
}
