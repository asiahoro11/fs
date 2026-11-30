export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message?: string,
    /** For 429: seconds until the client may retry (sent as Retry-After). */
    public readonly retryAfterSec?: number,
  ) {
    super(message ?? code);
  }
}

export const notFound = () => new AppError(404, 'not_found', 'Not found');
export const forbidden = () => new AppError(403, 'forbidden', 'Insufficient permission');
