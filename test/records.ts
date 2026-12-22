import { readFile } from "node:fs/promises";
import type { Fields } from "../src/config.ts";

/** Wait for complete JSONL records, not directory events that the OS can coalesce. */
export async function records(path: string, predicate: (rows: Fields[]) => boolean): Promise<Fields[]> {
  const deadline = performance.now() + 3500;
  let previous = "";
  do {
    const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return ""; // The fixture creates the log on its first write.
      throw error;
    });
    const complete = text.slice(0, text.lastIndexOf("\n") + 1);
    if (complete !== previous) {
      previous = complete;
      const rows = complete.trimEnd().split("\n").map(line => JSON.parse(line) as Fields);
      if (predicate(rows)) return rows;
    }
    await Bun.sleep(10);
  } while (performance.now() < deadline);
  throw new Error(`Fixture timed out waiting for ${predicate}`);
}
