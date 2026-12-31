import type { InvalidationBus, InvalidationMessage } from "./types";

/** Publish/subscribe transport used by `RedisInvalidationBus`. */
export interface RedisPubSub {
  publish(channel: string, message: string): Promise<unknown>;
  /** `onReconnect` signals that messages may have been missed. */
  subscribe(
    channel: string,
    onMessage: (message: string) => void,
    onReconnect: () => void,
  ): Promise<() => Promise<unknown>>;
}

/** `subscriber` must be a dedicated connection, e.g. `client.duplicate()`. */
export function ioredisPubSub(
  publisher: { publish(channel: string, message: string): Promise<unknown> },
  subscriber: {
    subscribe(channel: string): Promise<unknown>;
    unsubscribe(channel: string): Promise<unknown>;
    on(event: string, listener: (...args: any[]) => void): unknown;
    off(event: string, listener: (...args: any[]) => void): unknown;
  },
): RedisPubSub {
  return {
    publish: (channel, message) => publisher.publish(channel, message),
    async subscribe(channel, onMessage, onReconnect) {
      const listener = (from: string, message: string) => {
        if (from === channel) onMessage(message);
      };
      subscriber.on("message", listener);
      subscriber.on("ready", onReconnect);
      await subscriber.subscribe(channel);
      return () => {
        subscriber.off("message", listener);
        subscriber.off("ready", onReconnect);
        return subscriber.unsubscribe(channel);
      };
    },
  };
}

/** `subscriber` must be a dedicated, connected client. */
export function nodeRedisPubSub(
  publisher: { publish(channel: string, message: string): Promise<unknown> },
  subscriber: {
    subscribe(channel: string, listener: (message: string) => void): Promise<unknown>;
    unsubscribe(channel: string): Promise<unknown>;
    on(event: string, listener: (...args: any[]) => void): unknown;
    off(event: string, listener: (...args: any[]) => void): unknown;
  },
): RedisPubSub {
  return {
    publish: (channel, message) => publisher.publish(channel, message),
    async subscribe(channel, onMessage, onReconnect) {
      subscriber.on("ready", onReconnect);
      await subscriber.subscribe(channel, onMessage);
      return () => {
        subscriber.off("ready", onReconnect);
        return subscriber.unsubscribe(channel);
      };
    },
  };
}

/** Tells other servers to drop invalidated entries from their memory. */
export class RedisInvalidationBus implements InvalidationBus {
  constructor(
    private readonly pubsub: RedisPubSub,
    private readonly channel = "nss:cache:invalidate",
  ) {}

  async publish(message: InvalidationMessage): Promise<void> {
    await this.pubsub.publish(this.channel, JSON.stringify(message));
  }

  subscribe(onMessage: (message: InvalidationMessage) => void, onReconnect: () => void) {
    return this.pubsub.subscribe(
      this.channel,
      (text) => {
        let message: InvalidationMessage;
        try {
          message = JSON.parse(text) as InvalidationMessage;
        } catch {
          return; // not ours
        }
        if (message && typeof message === "object") onMessage(message);
      },
      onReconnect,
    );
  }
}
