export class Fault extends Error {
  readonly code: string
  readonly status: number
  readonly details?: Record<string, string>
  constructor(code: string, status = 400, details?: Record<string, string>) {
    super(code)
    this.code = code
    this.status = status
    this.details = details
  }
}
