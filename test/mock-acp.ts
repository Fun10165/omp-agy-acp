#!/usr/bin/env bun
import { appendFileSync, watch, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

const log = process.env.MOCK_AGY_LOG!;
const sessionId = "f24abc4d-a8ff-4194-8449-53c309c23102";
const cwd = process.cwd();
const response = (id: unknown, result: unknown) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
const update = (value: unknown) => console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: value } }));
const record = (value: unknown) => appendFileSync(log, `${JSON.stringify(value)}\n`);
/** Surface an ordering dependency without relying on a timing delay. */
async function awaitLog(marker: string): Promise<void> {
  const ready = Promise.withResolvers<void>();
  const scan = () => { if (readFileSync(log, "utf8").includes(marker)) ready.resolve(); };
  const watcher = watch(dirname(log), scan);
  try { scan(); await ready.promise; } finally { watcher.close(); }
}
const input = createInterface({ input: process.stdin });
const remote = async (operation: string, to?: string, replyTo?: string) => {
  const endpoint = process.env.OMP_AGY_IRC_URL;
  const agent = process.env.OMP_AGY_IRC_AGENT;
  const token = process.env.OMP_AGY_IRC_TOKEN;
  const result = await fetch(`${endpoint}/message`, { method: "POST", headers: { "x-omp-agent": agent!, authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ operation: operation === "fake" ? "send_message" : operation, to, replyTo, ...(to ? { message: "message from native ACP" } : {}), ...(operation === "fake" ? { from: "Main" } : {}) }) });
  record({ message: operation, status: result.status, details: await result.json() });
};
let pending: unknown;
let held: unknown;
let heldForSteering: string | undefined;
let rejectSteer = false;
let schemaCorrection = false;
const activeSteeringTools = new Set<string>();
const authMode = process.env.MOCK_AGY_AUTH;
const nonOAuthMethods = ["gemini-api-key", "agent-platform"].map(id => ({ id, name: id }));
const oauthMethods = authMode === "no-oauth" ? [] : authMode === "business-only"
  ? [{ id: "oauth-business", name: "Google Workspace" }]
  : [{ id: "oauth-business", name: "Google Workspace" }, { id: "oauth-personal", name: "Google Account" }];
let authenticated = !authMode;
const authRequired = (id: unknown) => console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Authentication required" } }));
let selectedModel = authMode ? "gemini-4-hydrogen" : "gemini-default";
let selectedEffort = "low";
const configOptions = () => authMode ? [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: selectedModel,
    options: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"].map(value => ({ value, name: value })) },
  { id: "thought_level", name: "Thinking level", category: "thought_level", type: "select", currentValue: selectedEffort,
    options: ["low", "medium", "high", "xhigh"].map(value => ({ value, name: value })) },
] : [
  { id: "model-selector-v2", name: "Model", category: "model", type: "select", currentValue: selectedModel,
    options: [{ group: "available", name: "Available", options: [{ value: "gemini-default" }, { value: "gemini-demo" }, { value: "test/model.fast" }] }] },
  { id: selectedModel === "gemini-demo" ? "effort-for-demo" : "effort-for-default", name: "Thinking level", category: "thought_level", type: "select", currentValue: selectedEffort,
    options: selectedModel === "gemini-demo" ? [{ value: "low" }, { value: "medium" }]
      : selectedModel === "test/model.fast" ? [{ value: "low" }, { value: "balanced-plus" }] : [{ value: "low" }] },
];
input.on("line", async line => {
  const message = JSON.parse(line);
  record({ ...message, pid: process.pid, ...(message.method === "initialize" && { argv: process.argv.slice(2) }) });
  const id = message.id;
  switch (message.method) {
    case "initialize": response(id, { protocolVersion: 1, authMethods: [...nonOAuthMethods, ...oauthMethods], agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } } }); return;
    case "session/new":
      if (message.params.cwd !== cwd || Object.keys(message.params).sort().join(",") !== "cwd,mcpServers" || message.params.mcpServers.length !== 0) {
        record({invalidSession: message.params, expectedCwd:cwd});
        process.exit(9);
      }
      if (!authenticated) { authRequired(id); return; }
      response(id, { sessionId, configOptions: configOptions(), models: {
        currentModelId: authMode ? `${selectedModel}-${selectedEffort}` : selectedModel,
        availableModels: authMode ? ["gemini-4-neon-xhigh", "gemini-4-hydrogen-low"].map(modelId => ({ modelId, name: modelId })) : [{ modelId: "gemini-demo-medium" }],
      } }); return;
    case "session/resume": case "session/load":
      if (message.params.sessionId !== sessionId) process.exit(8);
      if (!authenticated) { authRequired(id); return; }
      response(id, { configOptions: configOptions() }); return;
    case "session/set_config_option":
      if (authMode && message.params.configId === "model" && message.params.value === "gemini-4-neon") selectedModel = message.params.value;
      else if (authMode && message.params.configId === "thought_level" && selectedModel === "gemini-4-neon" && ["high", "xhigh"].includes(message.params.value)) selectedEffort = message.params.value;
      else if (message.params.configId === "model-selector-v2" && ["gemini-demo", "test/model.fast"].includes(message.params.value)) selectedModel = message.params.value;
      else if (message.params.configId === "effort-for-demo" && selectedModel === "gemini-demo" && message.params.value === "medium") selectedEffort = message.params.value;
      else if (message.params.configId === "effort-for-default" && selectedModel === "test/model.fast" && message.params.value === "balanced-plus") selectedEffort = message.params.value;
      else { process.exit(7); }
      response(id, { configOptions: configOptions() }); return;
    case "session/close": response(id, {}); return;
    case "authenticate":
      if (authMode === "interactive") { authRequired(id); return; }
      if (authMode === "timeout") return;
      if (!oauthMethods.some(method => method.id === message.params.methodId)) process.exit(6);
      authenticated = true;
      response(id, {}); return;
    case "session/prompt": {
      if (!authenticated) process.exit(5);
      const prompt = String(message.params.prompt[0].text).split("Complete assignment thoroughly:\n\n").at(-1)!;
      if (prompt === "CHECK_ENV") record({ noLease: !process.env.OMP_AGY_IRC_AGENT && !process.env.OMP_AGY_IRC_TOKEN && !process.env.OMP_AGY_IRC_URL });
      if (prompt.includes("SCHEMA_FIX") || prompt.includes("SCHEMA_BAD") || prompt.startsWith("Correct your final JSON")) {
        if (prompt.includes("SCHEMA_FIX")) schemaCorrection = true;
        const value = schemaCorrection && prompt.startsWith("Correct") ? '{"answer":42}' : '{"answer":"not a number"}';
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } });
        response(id, { stopReason: "end_turn" });
        return;
      }
      if (prompt === "WRITE_CHECKOUT") {
        await Bun.write("isolated.txt", "from checkout");
        record({ checkoutCwd: cwd });
      }
      if (prompt === "回复 ok") {
        await awaitLog('"hostedToolResult"');
        update({ sessionUpdate: "usage_update", used: 120, size: 500 });
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });
        response(id, { stopReason: "end_turn" });
        return;
      }
      if (["STEER_AFTER_TOOLS", "STEER_TOOL_END_TURN", "STOP_DURING_TOOL"].includes(prompt)) {
        held = id;
        heldForSteering = prompt;
        activeSteeringTools.add("first");
        activeSteeringTools.add("last");
        update({ sessionUpdate: "tool_call", toolCallId: "first", name: "First tool", status: "pending" });
        update({ sessionUpdate: "tool_call_update", toolCallId: "first", status: "in_progress" });
        update({ sessionUpdate: "tool_call", toolCallId: "last", name: "Last tool", status: "pending" });
        await awaitLog('"finishFirstTool":true');
        if (held !== id) return;
        activeSteeringTools.delete("first");
        record({ settledSteeringTool: "first" });
        update({ sessionUpdate: "tool_call_update", toolCallId: "first", status: "completed" });
        await awaitLog('"finishLastTool":true');
        if (held !== id) return;
        update({ sessionUpdate: "tool_call_update", toolCallId: "last", status: "in_progress" });
        activeSteeringTools.delete("last");
        record({ settledSteeringTool: "last" });
        const last = { sessionUpdate: "tool_call_update", toolCallId: "last", status: "failed" };
        if (prompt === "STEER_TOOL_END_TURN") {
          held = undefined;
          heldForSteering = undefined;
          // A final tool update and the original prompt response can arrive in one read.
          const lines = [
            { method: "session/update", params: { sessionId, update: last } },
            { method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Original completed" } } } },
            { id, result: { stopReason: "end_turn" } },
          ];
          process.stdout.write(lines.map(line => JSON.stringify({ jsonrpc: "2.0", ...line })).join("\n") + "\n");
        } else update(last);
        return;
      }
      if (prompt === "STEER_ME" || prompt === "STEER_TIMEOUT" || prompt === "STEER_REJECT") {
        held = id;
        heldForSteering = prompt;
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Partial progress" } });
        record({ heldForSteering });
        if (prompt === "STEER_TIMEOUT") {
          await awaitLog('"method":"session/cancel"');
          await Bun.sleep(150);
          held = undefined;
          heldForSteering = undefined;
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: " original completed" } });
          response(id, { stopReason: "end_turn" });
        }
        return;
      }
      if (held !== undefined && heldForSteering) process.exit(13);
      if (rejectSteer && prompt.includes("CHANGE_DIRECTION")) {
        rejectSteer = false;
        console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32602, message: "rejected test continuation" } }));
        return;
      }
      if (prompt.includes("CHANGE_DIRECTION")) {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Changed direction" } });
        response(id, { stopReason: "end_turn" });
        return;
      }
      if (prompt.includes("STALE HOLD")) await remote("stale");
      if (prompt.includes("HOLD")) { held = id; return; }
      if (prompt.includes("NATIVE_MESSAGE")) await awaitLog('"nativePeerWaiting":true');
      if (prompt.includes("MESSAGE")) {
        await remote("list_peers"); await remote("send_message", "Peer"); await remote("reply", "Peer", "abc-123");
        await remote("send_message", "all"); await remote("send_message", "Peer/model"); await remote("fake", "Peer");
      }
      pending = id;
      update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "checking" } });
      update({ sessionUpdate: "plan", entries: [{ status: "in_progress", content: "make the mock edit" }] });
      update({ sessionUpdate: "tool_call", toolCallId: "t1", name: "edit_file", status: "pending", rawInput: { path: "test-only.txt" } });
      const options = prompt === "ALWAYS" ? [{ kind: "allow_always", optionId: "persist" }, { kind: "reject_always", optionId: "never" }]
        : [{ kind: "allow_once", optionId: "yes" }, { kind: "reject_once", optionId: "no" }];
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/request_permission", id: "permission", params: { sessionId, toolCall: { toolCallId: "t1", kind: "edit", title: "Test edit", rawInput: { path: "test-only.txt" } }, options } }));
      return;
    }
    case "session/cancel":
      if (heldForSteering === "STEER_TIMEOUT") return;
      if (heldForSteering) {
        if (activeSteeringTools.size) {
          record({ cancelledActiveSteeringTools: [...activeSteeringTools] });
          activeSteeringTools.clear();
        }
        const prompt = held;
        held = undefined;
        rejectSteer = heldForSteering === "STEER_REJECT";
        heldForSteering = undefined;
        record({ cancelledSteeringPrompt: prompt });
        response(prompt, { stopReason: "cancelled" });
        return;
      }
      if (held !== undefined) {
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "LATE" } });
        response(held, { stopReason: "cancelled" });
      }
      return;
  }
  if (id === "permission") {
    const allowed = message.result.outcome.optionId === "yes";
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: allowed ? "completed" : "failed", rawOutput: { allowed } });
    update({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: allowed ? "completed" : "failed" });
    update({ sessionUpdate: "usage_update", used: 120, size: 500 });
    update({ sessionUpdate: "agent_message_chunk", messageId: "text", content: { type: "text", text: "all " } });
    update({ sessionUpdate: "agent_message_chunk", messageId: "text", content: { type: "text", text: "done" } });
    response(pending, { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 8, thoughtTokens: 2, cachedReadTokens: 20, totalTokens: 130 } });
  }
});
