import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface GoldenMaster {
  fn: string;
  stateIn: unknown;
  event: unknown;
  nowIso: string;
  stateOut: unknown;
  messagesOut: unknown[];
}

export interface GoldenMasterFile {
  filename: string;
  record: GoldenMaster;
}

export function plainJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, sortJson(child)])
    );
  }
  return value;
}

export function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value), null, 2);
}

export class GoldenMasterRecorder {
  private readonly files = new Map<string, GoldenMasterFile>();
  private readonly seen = new Set<string>();

  async wrap(
    filename: string,
    fn: string,
    state: { current: unknown },
    event: unknown,
    nowIso: string,
    messagesOut: unknown[],
    invoke: () => void | Promise<void>
  ): Promise<GoldenMaster> {
    const stateIn = plainJson(state.current);
    await invoke();
    const record: GoldenMaster = {
      fn,
      stateIn,
      event: plainJson(event),
      nowIso,
      stateOut: plainJson(state.current),
      messagesOut: plainJson(messagesOut),
    };
    const key = stableJson(record);
    if (!this.seen.has(key)) {
      this.seen.add(key);
      this.files.set(filename, { filename, record });
    }
    return record;
  }

  get filesToWrite(): GoldenMasterFile[] {
    return [...this.files.values()].sort((left, right) =>
      left.filename.localeCompare(right.filename)
    );
  }
}

export function goldenDirectory(fromUrl: string): string {
  return fileURLToPath(new URL("../../tests/golden/", fromUrl));
}

export async function readGoldenMasters(directory: string): Promise<GoldenMasterFile[]> {
  const filenames = (await readdir(directory))
    .filter((filename) => filename.endsWith(".json"))
    .sort((left, right) => left.localeCompare(right));
  return Promise.all(
    filenames.map(async (filename) => ({
      filename,
      record: JSON.parse(await readFile(join(directory, filename), "utf8")) as GoldenMaster,
    }))
  );
}

export async function writeGoldenMasters(
  directory: string,
  files: GoldenMasterFile[]
): Promise<void> {
  await mkdir(directory, { recursive: true });
  for (const { filename, record } of files) {
    if (basename(filename) !== filename || !filename.endsWith(".json")) {
      throw new Error(`invalid golden-master filename: ${filename}`);
    }
    await writeFile(join(directory, filename), `${stableJson(record)}\n`, "utf8");
  }
}
