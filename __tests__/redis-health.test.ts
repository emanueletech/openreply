import { describe, it, expect } from "vitest";
import {
  isRedisConnectionError,
  redisReachable,
} from "@/lib/alerts/redis-health";

describe("isRedisConnectionError", () => {
  it("riconosce l'errore del riavvio di Redis del 06/12/2026", () => {
    expect(
      isRedisConnectionError(
        "DM worker process error: connect ECONNREFUSED 172.18.0.6:6379"
      )
    ).toBe(true);
    expect(
      isRedisConnectionError("DM worker process error: Connection is closed.")
    ).toBe(true);
  });

  it("lascia passare gli altri errori del worker", () => {
    expect(
      isRedisConnectionError("DM worker process error: Missing lock for job 42")
    ).toBe(false);
  });

  it("non tocca gli errori di rete di altre sorgenti", () => {
    // Un ECONNREFUSED verso Meta è un altro problema e va avvisato.
    expect(isRedisConnectionError("Instagram API: connect ECONNREFUSED")).toBe(false);
  });
});

describe("redisReachable", () => {
  const noSleep = async () => undefined;

  function pingThatFails(times: number) {
    let calls = 0;
    const ping = async () => {
      calls++;
      if (calls <= times) throw new Error("ECONNREFUSED");
      return "PONG";
    };
    return { ping, calls: () => calls };
  }

  it("vero subito se Redis risponde", async () => {
    const p = pingThatFails(0);
    expect(await redisReachable(p.ping, { attempts: 5, delayMs: 1, sleep: noSleep })).toBe(true);
    expect(p.calls()).toBe(1);
  });

  it("tace su un riavvio che rientra entro i tentativi", async () => {
    const p = pingThatFails(3);
    expect(await redisReachable(p.ping, { attempts: 5, delayMs: 1, sleep: noSleep })).toBe(true);
  });

  it("falso se resta giù per tutti i tentativi", async () => {
    const p = pingThatFails(Infinity);
    expect(await redisReachable(p.ping, { attempts: 5, delayMs: 1, sleep: noSleep })).toBe(false);
    expect(p.calls()).toBe(5);
  });

  it("aspetta fra un tentativo e l'altro, non prima del primo", async () => {
    const attese: number[] = [];
    const p = pingThatFails(Infinity);
    await redisReachable(p.ping, {
      attempts: 3,
      delayMs: 30_000,
      sleep: async (ms) => void attese.push(ms),
    });
    expect(attese).toEqual([30_000, 30_000]);
  });
});
