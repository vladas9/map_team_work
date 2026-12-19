import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type SessionEntry = { session_id: string; generation: number; tasks_done: number };

/** thread_id -> {session_id, generation, tasks_done}, persisted in a local JSON file. */
export class SessionStore {
  private data: Record<string, SessionEntry> = {};

  constructor(private readonly file: string) {
    if (existsSync(file)) {
      try {
        this.data = JSON.parse(readFileSync(file, 'utf8')) as Record<string, SessionEntry>;
      } catch (e) {
        throw new Error(`cannot parse ${file}: ${(e as Error).message}`);
      }
    }
  }

  get(threadId: string): SessionEntry | undefined {
    return this.data[threadId];
  }

  set(threadId: string, entry: SessionEntry): void {
    this.data[threadId] = entry;
    this.save();
  }

  delete(threadId: string): void {
    if (threadId in this.data) {
      delete this.data[threadId];
      this.save();
    }
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n');
    renameSync(tmp, this.file);
  }
}
