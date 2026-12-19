// Thin client for the machine HTTP API described in API.md.

export type Task = {
  id: string; thread_id: string; title: string; spec: string; acceptance: string;
  status: 'pending' | 'claimed' | 'waiting' | 'review' | 'done' | 'failed' | 'cancelled';
  assignee: string | null; depends_on: string[];
  attempts: number; result: string | null; branch: string | null;
  review_notes: string | null; reported: boolean; created_at: number; updated_at: number;
};
export type Thread = {
  id: string; title: string; goal: string; owner_machine: string | null;
  session_generation: number; rotate_requested: boolean;
  tasks_since_rotation: number; summary: string; status: 'active' | 'closed';
};
export type MemoryEntry = {
  id: string; scope: 'global' | 'thread' | 'machine'; scope_id: string | null;
  key: string; content: string; tags: string[]; created_by: string; created_at: number;
};
export type ModelConfig = { model: string; effort: string };
export type ClaimResponse = { task: Task | null; thread?: Thread; memory?: MemoryEntry[] };
export type TaskContext = { task: Task; thread: Thread; memory: MemoryEntry[] };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body: Record<string, unknown>,
  ) {
    super(`${status} ${code}${message ? `: ${message}` : ''}`);
  }
}

export class Api {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
    private readonly timeoutMs = 30_000,
  ) {}

  async request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await fetch(this.baseUrl + path, {
      method,
      headers: {
        authorization: `Bearer ${this.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      if (res.ok) throw new ApiError(res.status, 'bad_json', text.slice(0, 200), {});
    }
    if (!res.ok) {
      throw new ApiError(res.status, String(json.error ?? 'http_error'), String(json.message ?? ''), json);
    }
    return json as T;
  }

  heartbeat(current_task: string | null) {
    return this.request<{ ok: true; paused: boolean }>('POST', '/api/heartbeat', { current_task });
  }
  config(role: 'worker' | 'lead', threadId?: string) {
    const q = new URLSearchParams({ role });
    if (threadId) q.set('thread_id', threadId);
    return this.request<ModelConfig>('GET', `/api/config?${q}`);
  }
  claim() {
    return this.request<ClaimResponse>('POST', '/api/tasks/claim', {});
  }
  task(id: string) {
    return this.request<TaskContext>('GET', `/api/tasks/${encodeURIComponent(id)}`);
  }
  result(id: string, body: { result: string; branch?: string; files?: string[]; questions?: string[]; auto?: boolean }) {
    return this.request<{ ok: true }>('POST', `/api/tasks/${encodeURIComponent(id)}/result`, body);
  }
  fail(id: string, error: string) {
    return this.request<{ status: string }>('POST', `/api/tasks/${encodeURIComponent(id)}/fail`, { error });
  }
  thread(id: string) {
    return this.request<Thread>('GET', `/api/threads/${encodeURIComponent(id)}`);
  }
  summary(threadId: string, summary: string) {
    return this.request<{ session_generation: number }>(
      'POST', `/api/threads/${encodeURIComponent(threadId)}/summary`, { summary });
  }
  leadTake(takeover: boolean) {
    return this.request<{ epoch: number; expires_at: number }>(
      'POST', '/api/lead/take', takeover ? { takeover: true } : {});
  }
  leadHeartbeat(epoch: number) {
    return this.request<{ expires_at: number }>('POST', '/api/lead/heartbeat', { epoch });
  }
  leadRelease(epoch: number) {
    return this.request<{ ok: true }>('POST', '/api/lead/release', { epoch });
  }
}
