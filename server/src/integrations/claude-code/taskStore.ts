import type { ClaudeCodeTaskRecord } from "./taskManager";

/**
 * The storage operations this integration needs. Declared here so the
 * integration does not import the platform layer; the platform StorageProvider
 * satisfies it structurally.
 */
export interface ClaudeCodeTaskStorage {
  setDurable<T>(collection: string, id: string, data: T): Promise<void>;
  list<T>(collection: string, filter?: (item: T) => boolean): T[];
}

/** Durable collection for generation tasks. Keys are composite: projectId:taskId. */
export const CLAUDE_CODE_TASK_COLLECTION = "claudeCodeTasks";

export interface ClaudeCodeTaskStore {
  /** Resolves only after the storage has acknowledged the write. */
  save(record: ClaudeCodeTaskRecord): Promise<void>;
  listAll(): ClaudeCodeTaskRecord[];
}

function taskKey(projectId: string, taskId: string): string {
  return `${projectId}:${taskId}`;
}

export function createStorageTaskStore(
  storage: ClaudeCodeTaskStorage,
): ClaudeCodeTaskStore {
  return {
    async save(record) {
      await storage.setDurable(
        CLAUDE_CODE_TASK_COLLECTION,
        taskKey(record.projectId, record.taskId),
        record,
      );
    },
    listAll() {
      return storage.list<ClaudeCodeTaskRecord>(CLAUDE_CODE_TASK_COLLECTION);
    },
  };
}

/** Keeps tasks in memory only. Used by tests and by callers without durable storage. */
export function createMemoryTaskStore(): ClaudeCodeTaskStore & {
  readonly records: Map<string, ClaudeCodeTaskRecord>;
} {
  const records = new Map<string, ClaudeCodeTaskRecord>();
  return {
    records,
    async save(record) {
      records.set(
        taskKey(record.projectId, record.taskId),
        structuredClone(record),
      );
    },
    listAll() {
      return [...records.values()].map((record) => structuredClone(record));
    },
  };
}
