---
name: omp-peer
description: List OMP peers, send a message, or reply to a peer when this Antigravity session was started by omp-agy-acp.
---

Use the peer command only in a session launched by `omp-agy-acp`. Invoke the bundled `peer.ts` by its full skill-relative path with `bun run`. Use standard shell quoting for each argument. Keep the connection environment private.

- `bun run <skill-directory>/peer.ts list_peers`
- `bun run <skill-directory>/peer.ts send_message <peer-id> '<message>'`
- `bun run <skill-directory>/peer.ts reply <peer-id> <message-id> '<message>'`

A successful receipt reports native OMP delivery. The peer may reply later. Treat a failed receipt as a failed send and keep its error visible. Use the ID from the message header when replying. Broadcasts are reserved for OMP Main.
