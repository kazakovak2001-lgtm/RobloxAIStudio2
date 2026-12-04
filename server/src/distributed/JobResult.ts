/**
 * Result of one distributed job. Moved out of CompilerWorkerNode (stage 2),
 * which was removed with the compiler/ chain it depended on.
 */
export interface JobResult {
  jobId: string;
  success: boolean;
  data?: unknown;
  error?: string;
  durationMs: number;
  workerId: string;
}
