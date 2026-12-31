export class CloudProviderError extends Error {
  readonly retryAfterMs: number | undefined;
  readonly httpStatus: number | undefined;
  /** Boat had no place for a start, or had too many of them: nobody's own fault, and nothing was made. */
  readonly startRefused: boolean;

  constructor(
    public readonly code: string,
    message: string,
    public readonly retryable: boolean,
    options?: ErrorOptions & { retryAfterMs?: number | undefined; httpStatus?: number | undefined; startRefused?: boolean },
  ) {
    super(message, options);
    this.name = "CloudProviderError";
    this.retryAfterMs = options?.retryAfterMs;
    this.startRefused = options?.startRefused === true;
    this.httpStatus = Number.isInteger(options?.httpStatus) && options!.httpStatus! >= 100 && options!.httpStatus! < 600 ? options!.httpStatus : undefined;
  }
}

