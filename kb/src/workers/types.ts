export type Mode = "extract" | "code" | "review";

export type Effort = "low" | "medium" | "high" | "xhigh";

export type RunStatus = "ok" | "failed" | "timeout" | "quota" | "auth" | "unavailable";

export interface Capabilities {
  json: boolean;
  schema: boolean;
  edits: boolean;
  shell: boolean;
  resume: boolean;
}

export interface RunRequest {
  prompt: string;
  mode: Mode;
  cwd: string;
  model?: string;
  effort?: Effort;
  schema?: object;
  timeoutS?: number;
  resume?: string;
  /** Shell command prefixes allowed in code mode. */
  allow?: string[];
}

export interface RunResult {
  status: RunStatus;
  provider: string;
  model: string;
  text: string;
  data?: unknown;
  tokens: { input: number; output: number };
  durationS: number;
  conversationId?: string;
  error?: string;
}

export interface Provider {
  name: string;
  capabilities: Capabilities;
  bin(): string;
  detect(): Promise<{ available: boolean; version?: string }>;
  run(req: RunRequest): Promise<RunResult>;
}
