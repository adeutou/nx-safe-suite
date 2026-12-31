/** Remembers which events were handled. Implement it to use another database. */
export interface WebhookStore {
  /**
   * Reserves an event, atomically. Returns `"claimed"` if it is new or if its
   * reservation expired, `"processing"` if it is reserved, `"done"` if it was handled.
   */
  claim(key: string, token: string, leaseMs: number): Promise<"claimed" | "processing" | "done">;
  /**
   * Marks an event as handled for `retentionMs`. Returns false, and changes nothing,
   * if another token reserved it since.
   */
  complete(key: string, token: string, retentionMs: number): Promise<boolean>;
  /** Forgets the reservation of this token, so that the event can be handled again. */
  release(key: string, token: string): Promise<void>;
  /** Deletes what expired, if the database does not do it by itself. */
  purge?(): Promise<void>;
}
