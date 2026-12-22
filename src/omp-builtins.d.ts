declare module "@oh-my-pi/pi-coding-agent/config/registry" {
  interface SettingHandle { get(scope: object): unknown }
  export function lookup(id: string): SettingHandle | undefined;
}

declare module "@oh-my-pi/pi-coding-agent/config/settings" {
  interface ScopedSettings { grantAuthority?(): ScopedSettings; getModelRoles?(): Record<string, unknown> }
  export function findScopedSettings(cwd: string): ScopedSettings | undefined;
}

declare module "@oh-my-pi/pi-ai" {
  export interface Tool { name: string; description: string; parameters: unknown }
  export function toolWireSchema(tool: Tool): Record<string, unknown>;
}
