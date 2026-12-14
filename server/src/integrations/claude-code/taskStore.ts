import type { StorageProvider } from "../../platform/storage/StorageProvider";
import type { ClaudeCodeTaskRecord } from "./taskManager";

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
  storage: StorageProvider,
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
