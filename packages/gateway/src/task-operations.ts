import { randomBytes } from 'node:crypto'
import { bytes } from './security.js'

export const OPERATION_TTL = 15 * 60 * 1000
const MAX_OPERATIONS = 128
const MAX_RETAINED_BYTES = 4 * 1024 * 1024
export type OperationSubject = Readonly<{
  id: string
  goal: string
  provenance: 'model_declared'
}>
type Operation = OperationSubject & {
  state: 'active' | 'closed' | 'expired'
  createdAt: string
  expiresAt: string
  policyHash: string
}
export class TaskOperations {
  private readonly operations = new Map<string, Operation>()
  private readonly retiredCredentials = new Set<string>()
  credentials() {
    return [...this.operations.keys(), ...this.retiredCredentials]
  }
  invalidate() {
    for (const operation of this.operations.values())
      if (operation.state === 'active') operation.state = 'expired'
    this.expire()
  }
  private reclaimOperation() {
    const terminal = [...this.operations].find(([, entry]) => entry.state !== 'active')
    if (!terminal) return
    this.operations.delete(terminal[0])
    this.retiredCredentials.add(terminal[0])
    if (this.retiredCredentials.size > 1024)
      this.retiredCredentials.delete(this.retiredCredentials.values().next().value!)
  }
  private expire() {
    const now = Date.now()
    for (const operation of this.operations.values())
      if (operation.state === 'active' && now >= Date.parse(operation.expiresAt))
        operation.state = 'expired'
  }
  assertNoCredentials(value: unknown) {
    const encoded = JSON.stringify(value)
    if (this.credentials().some((credential) => encoded?.includes(credential)))
      throw new Error('Operation credentials cannot be embedded in content')
  }
  private budget(extra: unknown) {
    while (bytes([...this.operations.values()]) + bytes(extra) > MAX_RETAINED_BYTES) {
      if ([...this.operations.values()].some((entry) => entry.state !== 'active'))
        this.reclaimOperation()
      else throw new Error('Operation capacity exceeded')
    }
  }
  begin(input: unknown, policyHash: string) {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).join() !== 'goal' ||
      !('goal' in input) ||
      typeof input.goal !== 'string' ||
      !input.goal.trim() ||
      input.goal.length > 4096 ||
      Buffer.byteLength(input.goal) > 4096
    )
      throw new Error('A nonempty immutable goal is required')
    this.assertNoCredentials(input)
    this.expire()
    if (this.operations.size >= MAX_OPERATIONS) this.reclaimOperation()
    if (this.operations.size >= MAX_OPERATIONS) throw new Error('Operation capacity exceeded')
    const now = Date.now()
    const operation: Operation = {
      id: randomBytes(16).toString('hex'),
      goal: input.goal,
      provenance: 'model_declared',
      state: 'active',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + OPERATION_TTL).toISOString(),
      policyHash,
    }
    this.budget(operation)
    const credential = randomBytes(32).toString('hex')
    this.operations.set(credential, operation)
    return { operation_id: credential, ...this.publicOperation(operation) }
  }
  status(credential: unknown) {
    this.expire()
    if (typeof credential !== 'string' || !/^[a-f0-9]{64}$/.test(credential))
      throw new Error('Invalid operation credential')
    const operation = this.operations.get(credential)
    if (!operation) throw new Error('Invalid operation credential')
    return operation
  }
  access(credential: unknown, policyHash?: string) {
    const operation = this.status(credential)
    if (
      operation.state !== 'active' ||
      (policyHash !== undefined && operation.policyHash !== policyHash)
    )
      throw new Error('Invalid, closed, expired, or stale operation')
    return operation
  }
  current(subject: OperationSubject, policyHash: string) {
    this.expire()
    return [...this.operations.values()].some(
      (operation) =>
        operation.id === subject.id &&
        operation.state === 'active' &&
        operation.policyHash === policyHash &&
        operation.goal === subject.goal,
    )
  }
  credential(subject: OperationSubject) {
    return [...this.operations].find(([, operation]) => operation.id === subject.id)?.[0]
  }
  close(credential: unknown) {
    const operation = this.status(credential)
    if (operation.state === 'active') operation.state = 'closed'
    this.expire()
    return this.publicOperation(operation)
  }
  private publicOperation(operation: Operation) {
    return {
      id: operation.id,
      goal: operation.goal,
      provenance: operation.provenance,
      state: operation.state,
      createdAt: operation.createdAt,
      expiresAt: operation.expiresAt,
    }
  }
  list() {
    this.expire()
    return [...this.operations.values()].map((entry) => this.publicOperation(entry))
  }
}
