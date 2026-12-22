import { appendFileSync } from "node:fs";
import type { Context, HostApi, Ref, Registry } from "../src/host.ts";
import type { Fields } from "../src/config.ts";

interface FixtureHost extends HostApi {
  pi: Omit<HostApi["pi"], "AgentRegistry"> & {
    WaitTool: new (session: Fields) => { execute(id: string, args: Fields, signal: AbortSignal): Promise<unknown> };
    AgentRegistry: { global(): Registry & { register(input: Omit<Ref, "generation"> & Fields): Ref } };
  };
}

/** A simulated live peer waits through the installed binary's real registry, WaitTool and IRC bus. */
export default function install(host: FixtureHost): void {
  host.registerCommand("fixture-wait", {
    description: "Wait inside the native OMP IRC bus",
    async handler(_args: string, context: Context) {
      const log = process.env.MOCK_AGY_LOG!;
      const registry = host.pi.AgentRegistry.global();
      const record = (value: Fields) => appendFileSync(log, `${JSON.stringify(value)}\n`);
      registry.register({ id: "FixtureParent", displayName: "FixtureParent", kind: "sub", status: "running",
        session: { hasPendingWake: true, subscribeRunState() { return () => {}; } } });
      registry.register({ id: "Peer", displayName: "Peer", kind: "sub", parentId: "FixtureParent", status: "running",
        session: { hasIrcInterrupts() { return false; }, deliverIrcMessage(message: Fields) { record({ nativePeerDelivery: message }); return Promise.resolve("injected"); } } });
      const wait = new host.pi.WaitTool({ cwd: context.cwd, settings: host.pi.settings, agentRegistry: registry,
        taskDepth: 1, hasUI: false, getAgentId: () => "Peer", getSessionFile: () => null, getSessionSpawns: () => null });
      const waiting = wait.execute("integration-wait", {}, AbortSignal.timeout(2500));
      record({ nativePeerWaiting: true });
      await waiting;
      record({ nativeWaitReturned: true });
    },
  });
}
