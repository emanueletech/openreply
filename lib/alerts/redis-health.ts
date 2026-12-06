/**
 * Quando un Redis irraggiungibile merita una notifica.
 *
 * Il worker registra un ERROR a ogni tentativo di riconnessione fallito, quindi
 * anche il riavvio di pochi secondi di un aggiornamento (il 06/12/2026 lo ha
 * ricreato UGOS, alle 14:45) diventa una raffica di «DM worker process error:
 * connect ECONNREFUSED». A quel punto Redis è già tornato, la coda è salva su
 * disco e il worker si è ricollegato da solo: l'avviso non chiede niente a
 * nessuno.
 *
 * Il guasto vero si riconosce dalla durata, non dal singolo errore. E va
 * controllato senza passare da Redis, perché è proprio lui che manca.
 */

/** Il prefisso con cui il worker apre ogni errore di processo. */
export const WORKER_ERROR_PREFIX = "DM worker process error:";

/** Errori di rete di ioredis/BullMQ quando Redis non risponde. */
export const REDIS_CONNECTION_ERRORS = [
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "Connection is closed",
] as const;

export function isRedisConnectionError(message: string): boolean {
  return (
    message.startsWith(WORKER_ERROR_PREFIX) &&
    REDIS_CONNECTION_ERRORS.some((e) => message.includes(e))
  );
}

/**
 * Il filtro Prisma che toglie questi errori dagli avvisi per evento. Va nella
 * query e non in un `continue` dopo: un Redis giù per un'ora ne scrive migliaia,
 * e riempirebbero il `take` tenendo fuori ogni altro evento per 24 ore.
 */
export const redisConnectionErrorWhere = {
  AND: [
    { message: { startsWith: WORKER_ERROR_PREFIX } },
    { OR: REDIS_CONNECTION_ERRORS.map((e) => ({ message: { contains: e } })) },
  ],
};

export interface ReachableOptions {
  /** Quante volte provare prima di dichiararlo giù. */
  attempts: number;
  /** Attesa fra un tentativo e l'altro. */
  delayMs: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Vero se Redis risponde almeno una volta entro `attempts` tentativi. Con 5
 * tentativi a 30 secondi un riavvio per aggiornamento non arriva mai a fine
 * corsa: deve restare giù per più di due minuti.
 */
export async function redisReachable(
  ping: () => Promise<unknown>,
  { attempts, delayMs, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }: ReachableOptions
): Promise<boolean> {
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await sleep(delayMs);
    try {
      await ping();
      return true;
    } catch {
      // ancora giù: si riprova
    }
  }
  return false;
}
