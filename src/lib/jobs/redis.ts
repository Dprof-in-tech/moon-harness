// Redis connections for BullMQ
//
// Queues issue only regular commands and share the singleton. Workers (and
// QueueEvents) issue blocking commands and must each use their own connection
// from createRedisConnection(), sharing causes blocking-command deadlocks.
//
// `redis` / `getRedis()`    , singleton for queues and direct use (locks, cooldowns)
// `createRedisConnection()` , factory for Workers / QueueEvents

import Redis from "ioredis";
import { registerShutdownTask } from "./shutdown";

const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

// Singleton for direct Redis operations (e.g. alert cooldown keys in alerts.ts)

// Use lazyConnect to prevent connection attempts during build
let _redisClient: Redis | null = null;

export function getRedis(): Redis {
  if (!_redisClient) {
    _redisClient = new Redis(redisUrl, {
      maxRetriesPerRequest: null,
      lazyConnect: true,
    });

    // Handle connection events for monitoring
    _redisClient.on("connect", () => {
      console.log("Redis connected successfully");
    });

    _redisClient.on("error", (err) => {
      console.error("Redis connection error:", err);
    });

    _redisClient.on("ready", () => {
      console.log("Redis connection ready");
    });

    _redisClient.on("close", () => {
      console.log("Redis connection closed");
    });

    registerShutdownTask("redis", async () => {
      console.log("Closing Redis connection...");
      await _redisClient?.quit();
    });
  }

  return _redisClient;
}

// Backward-compatible singleton, forwards all commands to getRedis().
export const redis = new Proxy({} as Redis, {
  get(_target, prop) {
    const client = getRedis();
    const value = client[prop as keyof Redis];
    if (typeof value === "function") {
      return value.bind(client);
    }
    return value;
  },
});

// Factory, call once per Queue / Worker / QueueEvents instance
export function createRedisConnection(): Redis {
  return new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    lazyConnect: true,
  });
}
