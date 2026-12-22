export type ProviderErrorCode =
  | "authentication"
  | "rate_limit"
  | "network"
  | "timeout"
  | "invalid_request"
  | "model_not_found"
  | "context_length"
  | "unsupported_feature"
  | "server_error"
  | "invalid_response"
  | "aborted"
  | "unknown";

export interface ProviderErrorOptions {
  readonly provider: string;
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}

export class ProviderError extends Error {
  readonly details: ProviderErrorOptions;

  constructor(message: string, details: ProviderErrorOptions) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);

    this.name = "ProviderError";
    this.details = details;
  }
}
