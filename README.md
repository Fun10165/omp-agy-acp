# omp-agy-acp

Delegate tasks from [oh-my-pi (OMP)](https://github.com/can1357/oh-my-pi) to the [Antigravity CLI](https://antigravity.google/docs/cli/acp) over the Agent Client Protocol (ACP). The plugin runs through the official Antigravity CLI and its authenticated ACP session, without bypassing Antigravity's authentication or terms of service. It implements most of OMP's native `task` tool interface, including single tasks and batches, per-assignment model and effort selection, external delegation mentions, resumable conversations, structured output, and optional `ovnfs` isolation. Antigravity runs its own tools; you can follow the conversation in OMP's Agent Hub and receive the result in your main session.

## Quickstart

Install OMP, [Bun](https://bun.sh/) 1.4.4 or newer, and the official Antigravity CLI (`agy`). The plugin is tested with OMP 19.8.11.

```sh
omp plugin install github:Fun10165/omp-agy-acp
agy acp --app-data-dir antigravity-omp-subagent --login
omp
```

The login command signs you in to a dedicated Antigravity profile. In the new OMP session, try:

```text
Delegate to agy: read the README and summarize the setup steps. Do not edit files.
```

Open `/hub` to follow the task. OMP delivers the answer as a background job result.

## Features

- Use `agy` alongside native OMP agents in single tasks or batches.
- Choose an Antigravity model and reasoning effort for each assignment.
- Follow tool activity, token usage, and progress in Agent Hub. Send follow-ups or cancel a running task.
- Resume saved conversations and continue multi-step assignments from the last checkpoint.
- Validate structured results against JSON Schema and request corrections in the same conversation.
- Run isolated tasks in an optional `ovnfs` checkout.

## Usage

Ask the main agent to delegate to `agy`, or set `agent: "agy"` in an OMP `task` call. Here is a batch with one assignment:

```json
{
  "context": "Review the changes in the current working tree.",
  "tasks": [
    {
      "agent": "agy",
      "name": "Review",
      "solutionSpace": "",
      "task": "Identify missing test coverage and report the affected files."
    }
  ]
}
```

In flat mode, pass the task item directly. On OMP builds with external delegation mentions, you can also select an Antigravity model with `^` and ask the main agent to delegate to that selection.

### Direct commands

Use `/agy-acp` to manage a conversation yourself. Choose a model and effort available to your Antigravity account.

| Command | Action |
| --- | --- |
| `/agy-acp start NAME MODEL EFFORT TASK` | Start an agent and print its ID and recovery key. |
| `/agy-acp resume ID [MESSAGE]` | Continue a saved conversation by ID or recovery key. |
| `/agy-acp close ID` | Close the active agent. |

### Optional peer messaging

The bundled [Antigravity plugin](agy-plugin/) adds the `omp-peer` skill. It lets Antigravity list, message, and reply to other agents in the same OMP session. Enable `task.peerMessaging` in OMP and install the skill from a checkout of this repository in the Antigravity profile you use for OMP:

```sh
agy plugin install "$PWD/agy-plugin"
```

## Configuration

Set `OMP_AGY_CONFIG` to a JSON object before starting OMP. For example, to review each permission request and release idle connections after five minutes:

```sh
export OMP_AGY_CONFIG='{"permissionMode":"ask","idleMs":300000}'
omp
```

| Option | Default | Purpose |
| --- | --- | --- |
| `executable` | `agy.real` if available, otherwise `agy` | Path or command for the official CLI. |
| `appDataDir` | `antigravity-omp-subagent` | Dedicated profile under `~/.gemini`. Use the same name when signing in. |
| `stateDir` | `~/.omp/omp-agy-acp` | Recovery records, model catalog, and approval logs. |
| `taskModel`, `taskEffort` | Unset | Default model ID and effort for delegated tasks. |
| `permissionMode` | `inherit` | Delegated tasks inherit approval and grant one-time permissions. Use `ask` for interactive review or `policy` for exact `headlessAllow` rules. |
| `idleMs` | `0` | Idle timeout in milliseconds. Zero keeps connections open. |

See [configuration options](src/config.ts) for the full list.

## Development

```sh
git clone https://github.com/Fun10165/omp-agy-acp.git
cd omp-agy-acp
bun install --frozen-lockfile
bun run check
```

The checks run TypeScript, build the extension, and exercise an installed `omp` with a local ACP fixture. No Antigravity sign-in is needed for tests. With a working `ovnfs` installation, run `OVNFS_E2E=1 bun run test` to include checkout isolation.

For local development, run `omp plugin link "$PWD"` and restart OMP. OMP loads `src/index.ts` directly, so edits need no build step.

## License

[MIT](LICENSE)
