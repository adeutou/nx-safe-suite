import type { AuditEntry, AuditTransport } from "../types";

export interface HttpTransportOptions {
  /** Webhook URL to POST audit entries to. */
  url: string;
  /**
   * Additional headers sent with every request.
   * Use this to pass authentication tokens:
   * `headers: { Authorization: "Bearer <token>" }`
   */
  headers?: Record<string, string>;
  /**
   * Maximum number of attempts (initial + retries).
   * Defaults to `3`.
   */
  maxAttempts?: number;
  /**
   * Delay in ms between retry attempts.
   * Defaults to `500`.
   */
  retryDelayMs?: number;
  /**
   * Request timeout in ms.
   * Defaults to `5000`.
   */
  timeoutMs?: number;
  /**
   * When wrapped in a `QueueTransport`, POST each batch as a JSON array in a
   * single request instead of one request per entry. The endpoint must accept
   * arrays.
   * Defaults to `false`.
   */
  batch?: boolean;
}

/** `retryable: false` tells `QueueTransport` that trying again is pointless. */
class AuditHttpError extends Error {
  override readonly name = "AuditHttpError";

  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

/** Timeouts, rate limiting and server errors may go away; other statuses will not. */
function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 408 || status === 425 || status === 429;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * POSTs audit entries as JSON to an HTTP endpoint.
 * Retries on network errors, timeouts and 408, 425, 429 or 5xx responses.
 * Entries carry an `id` that the endpoint can use to ignore duplicates.
 *
 * @example
 * new HttpTransport({
 *   url: "https://ingest.example.com/audit",
 *   headers: { Authorization: `Bearer ${env.AUDIT_WEBHOOK_SECRET}` },
 * })
 */
export class HttpTransport implements AuditTransport {
  private readonly url: string;
  private readonly headers: Record<string, string>;
  private readonly maxAttempts: number;
  private readonly retryDelayMs: number;
  private readonly timeoutMs: number;
  readonly sendBatch?: (entries: readonly AuditEntry[]) => Promise<void>;

  constructor(opts: HttpTransportOptions) {
    this.url = opts.url;
    this.headers = opts.headers ?? {};
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
    this.retryDelayMs = opts.retryDelayMs ?? 500;
    this.timeoutMs = opts.timeoutMs ?? 5000;
    if (opts.batch) this.sendBatch = (entries) => this.post(JSON.stringify(entries));
  }

  async send(entry: AuditEntry): Promise<void> {
    await this.post(JSON.stringify(entry));
  }

  private async post(body: string): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.request(body);
        return;
      } catch (error) {
        const permanent = error instanceof AuditHttpError && !error.retryable;
        if (permanent || attempt >= this.maxAttempts) throw error;
        await delay(this.retryDelayMs * attempt);
      }
    }
  }

  private async request(body: string): Promise<void> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(this.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...this.headers },
        body,
        signal: controller.signal,
      });
      // Releases the connection. The body is not reported: endpoints often echo
      // the entry they reject.
      await res.body?.cancel().catch(() => undefined);
      if (!res.ok) {
        throw new AuditHttpError(
          `Audit webhook responded with HTTP ${res.status}`,
          isRetryableStatus(res.status),
        );
      }
    } catch (error) {
      if (controller.signal.aborted && !(error instanceof AuditHttpError)) {
        throw new AuditHttpError(`Audit webhook timed out after ${this.timeoutMs}ms`, true);
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}
