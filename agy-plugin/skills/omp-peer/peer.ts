export {};

const [operation, to, first, second, ...extra] = Bun.argv.slice(2);
const endpoint = process.env.OMP_AGY_IRC_URL;
const sender = process.env.OMP_AGY_IRC_AGENT;
const token = process.env.OMP_AGY_IRC_TOKEN;

/** The child sends only local coordination requests. The host binds the sender identity. */
async function main(): Promise<void> {
  if (!endpoint || !/^http:\/\/127\.0\.0\.1:\d+$/.test(endpoint) || !sender || !token) {
    throw new Error("OMP peer commands require an active local omp-agy-acp session");
  }
  const data = operation === "list_peers" && to === undefined ? { operation }
    : operation === "send_message" && to && first && second === undefined ? { operation, to, message: first }
    : operation === "reply" && to && first && second && !extra.length ? { operation, to, replyTo: first, message: second }
    : undefined;
  if (!data) throw new Error("expected list_peers | send_message PEER MESSAGE | reply PEER MESSAGE_ID MESSAGE");
  const response = await fetch(`${endpoint}/message`, { method: "POST", redirect: "error",
    headers: { "content-type": "application/json", "x-omp-agent": sender, authorization: `Bearer ${token}` },
    body: JSON.stringify(data), signal: AbortSignal.timeout(5_000) });
  console.log(await response.text());
  if (!response.ok) process.exitCode = 1;
}

try { await main(); }
catch (error) { console.error(error instanceof Error ? error.message : "peer request failed"); process.exitCode = 1; }
