import { appendFileSync } from "node:fs";
import { AssistantMessageEventStream, toolWireSchema, type Tool } from "@oh-my-pi/pi-ai";
import type { Fields } from "../src/config.ts";

/** An in-process model fixture sends one ordinary model-facing task tool call through OMP. */
export default function install(host: { registerProvider(name: string, provider: Fields): void;
  on(event: string, handler: (event: Fields) => void): void }): void {
  host.on("before_subagent_spawn", event => {
    appendFileSync(process.env.MOCK_AGY_LOG!, `${JSON.stringify({ spawnHook: event })}\n`);
  });
  host.registerProvider("fixture", {
    api: "fixture-task-drive", apiKey: "unused-fixture-key", baseUrl: "http://127.0.0.1:9",
    models: [{ id: "task-drive", name: "Task fixture", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32_000, maxTokens: 2048 }],
    streamSimple(model: Fields, context: { messages: Fields[]; tools: Tool[] }) {
      const lastUser = context.messages.findLastIndex(message => message.role === "user");
      const user = context.messages[lastUser];
      const done = context.messages.slice(lastUser + 1).findLast(message => message.role === "toolResult");
      // The provider context may wrap user input in additional OMP text blocks.
      const prompt = JSON.stringify(user?.content);
      const notice = context.messages.findLast(message => JSON.stringify(message.content)?.includes("Background job Agy has completed."));
      if (notice) appendFileSync(process.env.MOCK_AGY_LOG!, `${JSON.stringify({ backgroundResult: notice.content })}\n`);
      const tagged = /<MDL [^>]*agent=\\"(m\d+)\\"/.exec(prompt)?.[1];
      const selected = prompt?.includes("Run native validation") ? "unknown-fixture-agent" : tagged ?? (prompt?.includes("让 agy 回复 ok") ? "agy" : undefined);
      const batch = process.env.FIXTURE_BATCH === "true";
      const steps = process.env.FIXTURE_STEPS === "true";
      const task = context.tools?.find(tool => tool.name === "task" && (selected !== "agy" || tool.description.includes('agent: "agy"')));
      const stream = new AssistantMessageEventStream();
      if (done) appendFileSync(process.env.MOCK_AGY_LOG!, `${JSON.stringify({ hostedToolResult: done, requestedAgent: selected })}\n`);
      const call = !done && task && selected;
      const nativeWork = prompt?.includes("missing work") ? {} : steps ? { steps: ["Review fixture notes"] } : { task: "Review fixture notes" };
      const item = selected === "agy" || tagged
        ? { agent: selected, name: "Agy", solutionSpace: "", ...(steps ? { steps: ["回复 ok"], effort: "hi" } : { task: "回复 ok" }) }
        : { agent: selected, ...nativeWork, solutionSpace: "Known scope", ...(prompt?.includes("bad effort") && { effort: "medium" }) };
      const args = batch ? { context: "Fixture context", tasks: [item] } : item;
      const content = call ? [{ type: "toolCall" as const, id: "fixture-task-call", name: task.name, arguments: args }]
        : [{ type: "text" as const, text: "fixture finished" }];
      if (call) appendFileSync(process.env.MOCK_AGY_LOG!, `${JSON.stringify({
        toolCall: { name: task.name, args }, toolNames: context.tools.map(tool => tool.name), taskSchema: toolWireSchema(task),
        taskDescription: task.description,
      })}\n`);
      const stopReason = call ? "toolUse" : "stop";
      const message = { role: "assistant", content, api: model.api, provider: model.provider, model: model.id, stopReason, timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      stream.push({ type: "start", partial: { ...message, content: [] } });
      const block = content[0];
      if (block.type === "toolCall") {
        const partial = { ...message, content: [{ ...block, arguments: {} }] };
        stream.push({ type: "toolcall_start", contentIndex: 0, partial });
        stream.push({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(block.arguments), partial });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: block, partial: message });
      } else {
        stream.push({ type: "text_start", contentIndex: 0, partial: { ...message, content: [{ type: "text", text: "" }] } });
        stream.push({ type: "text_delta", contentIndex: 0, delta: block.text, partial: message });
        stream.push({ type: "text_end", contentIndex: 0, content: block.text, partial: message });
      }
      stream.push({ type: "done", reason: stopReason, message });
      return stream;
    },
  });
}
