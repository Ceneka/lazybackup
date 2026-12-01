/** Recovery failure with an HTTP status the API route can return directly. */
export class RecoveryError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'RecoveryError';
    this.status = status;
  }
}
