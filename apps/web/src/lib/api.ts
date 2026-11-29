export type SecretRef = { plaintext: string } | { keychain: string }
export type Upstream =
  | {
      transport: 'stdio'
      command: string
      args?: string[]
      env?: Record<string, SecretRef>
      disabled?: boolean
    }
  | { transport: 'http'; url: string; token?: SecretRef; disabled?: boolean }
export type Hook = 'tool.metadata' | 'tool.beforeCall' | 'tool.afterCall'
export type ToolScope =
  { mode: 'all' } | { mode: 'selected'; tools: { upstream: string; tool: string }[] }
export type Extension = {
  toolScope?: ToolScope
  transport: 'http' | 'nlip'
  endpoint: string
  hooks: Hook[]
  token?: SecretRef
}
export type DescriptionDraft = {
  original: string
  sanitized: string
  sentences: { text: string; removed: boolean }[]
}
export type BuiltinCheck = { enabled?: boolean; toolScope?: ToolScope }
export type LlmConfig = { endpoint: string; model: string; key: SecretRef }
export type Config = {
  version: 2
  port: number
  upstreams: Record<string, Upstream>
  security: {
    extensions: Record<string, Extension>
    llm?: LlmConfig
    builtin?: {
      'system-one'?: {
        enabled?: boolean
        toolScope?: ToolScope
        key?: SecretRef
        consent?: boolean
        endpoint?: string
        model?: string
        threshold?: number
        checks?: Partial<Record<Hook, BuiltinCheck>>
      }
    }
  }
}
export type SessionState =
  'awaiting_user' | 'approved' | 'attempted' | 'closed' | 'expired' | 'failed'
export type SessionSummary = {
  id: string
  extension: string
  tool: string
  upstream: string
  state: SessionState
  reasons: string[]
  createdAt: string
  expiresAt: string
}
export type SessionHistoryView = SessionSummary & {
  history: SessionHistory
}
export type HistoryEntry = {
  sequence: number
  at: string
  evaluationId: string
  extension: string
  hook: Hook
  requestId: string
  role: 'atg' | 'se' | 'user' | 'system'
  kind: 'pending' | 'check-sent' | 'message-sent' | 'context-submitted' | 'decision' | 'error'
  stage: 'check' | 'se-transport' | 'se-protocol' | 'context'
  text: string
  decision?: 'approve' | 'deny'
  origin?: 'peer' | 'transport'
  code?: string
  httpStatus?: number
}
export type SessionHistory = {
  revision: number
  entries: HistoryEntry[]
  dropped: number
}
export type ReviewLevel = 'green' | 'red'
export type Tool = {
  name: string
  server: string
  upstreamName: string
  version: string
  updatedAt?: string
  original: { description?: string; [key: string]: unknown }
  metadataCandidate?: unknown
  descriptionDraft?: DescriptionDraft
  overrideActive?: boolean
  metadataOverride?: { id: string; createdAt: string; denialHash: string; policyHash: string }
  revision?: {
    description: string
    originalHash: string
    policyHash: string
    status: 'approved' | 'blocked'
    reasons: string[]
  }
  review: {
    level: ReviewLevel
    score: number
    reasons: string[]
    engine: 'security-extensions'
    failed?: boolean
  }
  effective?: unknown
}
export type OperationView = Readonly<{
  id: string
  goal: string
  provenance: 'model_declared'
  state: 'active' | 'closed' | 'expired'
  createdAt: string
  expiresAt: string
}>
export type ConnectionState =
  | 'connected'
  | 'disconnected'
  | 'unconfigured'
  | 'disabled'
  | 'checking'
export type ConnectionStatus = {
  status: ConnectionState
  checkedAt?: string
}
export type ServiceConnections = {
  systemOne: ConnectionStatus
  llm: ConnectionStatus
}
export type GatewayState = {
  operations?: readonly OperationView[]
  upstreams?: Record<string, Upstream>
  restartRequired?: boolean
  tools: Tool[]
  reports: { server: string; status: string; tools: number; checkedAt: string; message?: string }[]
  events: { id: number; at: string; kind: string; detail: unknown }[]
  security: {
    extensions: Record<string, Extension>
    llmConfigured: boolean
    connections?: ServiceConnections
    builtin?: {
      'system-one': {
        enabled: boolean
        active: boolean
        configured: boolean
        toolScope?: ToolScope
        checks?: Partial<Record<Hook, { enabled: boolean; active: boolean; toolScope?: ToolScope }>>
      }
    }
  }
  sessions: SessionSummary[]
  engine: string
}

async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    signal,
    ...(body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
  })
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error(
      'Cannot reach the ATG API. Open the dashboard from the running ATG service.',
    )
  }
  const value = await response.json()
  if (!response.ok)
    throw new Error(
      typeof value?.error === 'string' ? value.error : `Request failed (${response.status}).`,
    )
  return value as T
}

export const gateway = {
  summary: (signal?: AbortSignal) => request<GatewayState>('summary', undefined, signal),
  config: (signal?: AbortSignal) => request<Config>('config', undefined, signal),
  rescan: () => request<unknown>('rescan', {}),
  metadataOverride: (
    name: string,
    version: string,
    action: 'grant' | 'revoke',
    confirmation?: string,
  ) =>
    request(`tools/${encodeURIComponent(name)}/metadata-override`, {
      version,
      action,
      ...(confirmation === undefined ? {} : { confirmation }),
    }),
  reviseDescription: (name: string, description: string, version: string) =>
    request<{ saved: true }>(`tools/${encodeURIComponent(name)}/description`, {
      description,
      version,
    }),
  changeUpstream: (action: 'add' | 'edit' | 'delete', name: string, upstream?: unknown) =>
    request<{ warning: string }>('upstreams', { action, name, upstream }),
  changeExtension: (action: 'add' | 'edit' | 'delete', name: string, extension?: Extension) =>
    request<{ warning: string }>('extensions', { action, name, extension }),
  setSystemOne: (enabled: boolean) =>
    request<{ warning: string }>('security/system-one', { enabled }),
  setSystemOneScope: (toolScope: ToolScope, hook?: Hook) =>
    request<{ warning: string }>('security/system-one', { toolScope, ...(hook ? { hook } : {}) }),
  setSystemOneCheck: (hook: Hook, enabled: boolean) =>
    request<{ warning: string }>('security/system-one', { hook, enabled }),
  saveLlm: (config: LlmConfig | { remove: true }) =>
    request<{ warning: string }>('security/llm', config),
  sessionHistory: (publicId: string, signal?: AbortSignal) =>
    request<SessionHistoryView>(
      `negotiations/${encodeURIComponent(publicId)}/history`,
      undefined,
      signal,
    ),
}

export type RunAction = (operation: () => Promise<string | void>) => Promise<void>
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : 'Request failed. Try again.'
