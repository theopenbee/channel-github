import { mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";

export const STATE_FILE = "state.json";
export const MAX_REMEMBERED = 5000;

export interface RepoCursor {
  issues_since: string;
  comments_since: string;
  issues_settled?: string;
  comments_settled?: string;
}

interface StateFile {
  version: 1;
  repos: Record<string, RepoCursor>;
  comments: string[];
  issues: string[];
  introduced: string[];
}

export class BoundedSet {
  private readonly ids = new Set<string>();

  constructor(
    private readonly max: number,
    ids: Iterable<string> = [],
  ) {
    for (const id of ids) this.add(id);
  }

  get size(): number {
    return this.ids.size;
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  add(id: string): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    while (this.ids.size > this.max) this.ids.delete(this.ids.values().next().value!);
    return true;
  }

  values(): string[] {
    return [...this.ids];
  }
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

function isCursor(value: unknown): value is RepoCursor {
  const v = value as RepoCursor;
  return !!v && typeof v.issues_since === "string" && typeof v.comments_since === "string";
}

export class State {
  readonly repos = new Map<string, RepoCursor>();
  comments = new BoundedSet(MAX_REMEMBERED);
  issues = new BoundedSet(MAX_REMEMBERED);
  introduced = new BoundedSet(MAX_REMEMBERED);

  constructor(private readonly dir: string) {}

  private get path(): string {
    return join(this.dir, STATE_FILE);
  }

  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return;
      throw err;
    }
    let data: Partial<StateFile>;
    try {
      data = JSON.parse(text) as Partial<StateFile>;
    } catch (err) {
      throw new Error(`${this.path} is damaged (${(err as Error).message}); delete it to start over, which brings in labelled issues again`);
    }
    for (const [repo, cursor] of Object.entries(data.repos ?? {})) if (isCursor(cursor)) this.repos.set(repo, { ...cursor });
    this.comments = new BoundedSet(MAX_REMEMBERED, strings(data.comments));
    this.issues = new BoundedSet(MAX_REMEMBERED, strings(data.issues));
    this.introduced = new BoundedSet(MAX_REMEMBERED, strings(data.introduced));
  }

  async save(): Promise<void> {
    const data: StateFile = {
      version: 1,
      repos: Object.fromEntries(this.repos),
      comments: this.comments.values(),
      issues: this.issues.values(),
      introduced: this.introduced.values(),
    };
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = this.path + ".tmp";
    const file = await open(tmp, "w", 0o600);
    try {
      await file.writeFile(JSON.stringify(data) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, this.path);
  }
}
