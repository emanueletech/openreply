/**
 * Telegram alerts for the failures nobody notices.
 *
 * Everything that has gone wrong on this instance went wrong quietly: webhooks
 * that stopped being delivered for 24 hours, comments that matched no campaign
 * and were dropped, a link nobody could open. The database recorded all of it
 * and no one was reading. This closes that gap.
 *
 * Deliberately narrow: it only reports things that are already stored, and it
 * never touches Instagram. If it breaks, nothing else stops.
 *
 * State lives in Redis, not in the schema: adding a "notified" column would
 * mean a migration on a fork that has to stay mergeable with upstream. Keys
 * expire on their own, so nothing accumulates.
 */

import { prisma } from "@/lib/db/client";
import Redis from "ioredis";
import {
  SWEEP_MESSAGE_PREFIX,
  sweepFailurePersists,
} from "@/lib/alerts/sweep-health";
import {
  redisConnectionErrorWhere,
  redisReachable,
} from "@/lib/alerts/redis-health";

// Qui non c'è BullMQ, quindi niente `maxRetriesPerRequest: null`: con quello,
// a Redis spento ogni comando restava in attesa per sempre e il giro di
// controlli si fermava al primo che lo toccava, senza un errore.
const redis = new Redis(process.env.REDIS_URL ?? "redis://redis:6379", {
  maxRetriesPerRequest: 2,
});
// Senza un listener ioredis stampa "Unhandled error event" a ogni tentativo di
// riconnessione; lo stato di Redis lo riporta già checkRedis.
redis.on("error", () => undefined);

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT_ID = process.env.TELEGRAM_CHAT_ID;

/** How long a sent alert is remembered, so the same one is not repeated. */
const SEEN_TTL_SECONDS = 7 * 24 * 3600;
/** Silence longer than this means the webhook delivery has stopped. */
const WEBHOOK_SILENCE_HOURS = Number(process.env.ALERT_WEBHOOK_SILENCE_HOURS ?? 6);
/** Warn this many days before the Instagram token expires. */
const TOKEN_WARN_DAYS = Number(process.env.ALERT_TOKEN_WARN_DAYS ?? 12);
const INTERVAL_MS = Number(process.env.ALERT_INTERVAL_MS ?? 15 * 60_000);
/** Quanto indietro si guarda per capire se lo sweep è ancora in errore. */
const SWEEP_WINDOW_MS = Number(process.env.ALERT_SWEEP_WINDOW_MS ?? 20 * 60_000);
/** Distanza minima fra due errori perché vengano da giri diversi. */
const SWEEP_PERSIST_MS = Number(process.env.ALERT_SWEEP_PERSIST_MS ?? 6 * 60_000);
/** Tentativi e attesa prima di dichiarare Redis giù: 5 × 30 s, oltre due minuti. */
const REDIS_ATTEMPTS = Number(process.env.ALERT_REDIS_ATTEMPTS ?? 5);
const REDIS_RETRY_MS = Number(process.env.ALERT_REDIS_RETRY_MS ?? 30_000);
const REDIS_PING_TIMEOUT_MS = 5_000;

async function send(text: string): Promise<boolean> {
  if (!BOT_TOKEN || !CHAT_ID) return false;
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: CHAT_ID,
        text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
      }),
    });
    if (!r.ok) console.error("[alerts] Telegram ha risposto", r.status);
    return r.ok;
  } catch (error) {
    console.error("[alerts] invio fallito:", (error as Error).message);
    return false;
  }
}

/** True the first time this key is seen; false afterwards. */
async function firstTime(key: string): Promise<boolean> {
  const set = await redis.set(`alert:${key}`, "1", "EX", SEEN_TTL_SECONDS, "NX");
  return set === "OK";
}

/**
 * Alerts that describe a state rather than an event — webhooks silent, token
 * expiring — have to clear themselves, or you are left wondering whether the
 * problem is still there. Fires once when it starts, once when it ends.
 */
async function stateAlert(key: string, bad: boolean, onBad: string, onGood: string) {
  const flag = `alert:state:${key}`;
  const wasBad = (await redis.get(flag)) === "1";
  if (bad && !wasBad) {
    if (await send(onBad)) await redis.set(flag, "1");
  } else if (!bad && wasBad) {
    if (await send(onGood)) await redis.del(flag);
  }
}

async function checkWebhookSilence() {
  const last = await prisma.webhookEvent.findFirst({
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (!last) return;

  const hours = (Date.now() - last.createdAt.getTime()) / 3600_000;
  await stateAlert(
    "webhook-silence",
    hours >= WEBHOOK_SILENCE_HOURS,
    `⚠️ <b>Nessun webhook da ${Math.floor(hours)} ore</b>\n\n` +
      `Instagram non sta consegnando eventi: i commenti li recupera il polling entro 5 minuti, ` +
      `ma i tap dei bottoni (follow gate e link finale) si perdono.\n\n` +
      `Di solito si risolve ri-eseguendo la sottoscrizione dei webhook.`,
    `✅ <b>Webhook tornati a funzionare</b>\n\nLe consegne da Instagram sono riprese.`
  );
}

async function checkToken() {
  const accounts = await prisma.instagramAccount.findMany({
    select: { username: true, tokenExpiresAt: true },
  });

  for (const a of accounts) {
    if (!a.tokenExpiresAt) continue;
    const days = Math.floor((a.tokenExpiresAt.getTime() - Date.now()) / 86400_000);
    await stateAlert(
      `token-${a.username}`,
      days <= TOKEN_WARN_DAYS,
      `⚠️ <b>Token Instagram in scadenza</b>\n\n` +
        `@${a.username} scade fra ${days} giorni (${a.tokenExpiresAt.toISOString().slice(0, 10)}).\n\n` +
        `Il rinnovo automatico parte quando mancano 10 giorni. Se questo avviso è ancora ` +
        `qui dopo quella soglia, il rinnovo non sta funzionando: le automazioni si fermerebbero ` +
        `alla scadenza senza altri errori.`,
      `✅ <b>Token Instagram di nuovo a posto</b>\n\n` +
        `@${a.username} ora scade fra più di ${TOKEN_WARN_DAYS} giorni.`
    );
  }
}

/**
 * Meta rejections that need no action from anyone.
 *
 * 2534025 fires when someone comments twice: the first comment got the DM, and
 * Instagram refuses a second private reply to the same person on the same post.
 * The recipient already has the link — alerting would train the reader to
 * ignore the channel, which costs more than the information is worth.
 */
const EXPECTED_META_SUBCODES = [2534025];

function needsNoAction(errorMessage: string | null): boolean {
  if (!errorMessage) return false;
  return EXPECTED_META_SUBCODES.some((c) => errorMessage.includes(`sub=${c}`));
}

async function checkFailedDms() {
  const failed = await prisma.dmLog.findMany({
    where: {
      status: "FAILED",
      createdAt: { gte: new Date(Date.now() - 24 * 3600_000) },
    },
    select: {
      id: true,
      commenterName: true,
      commentText: true,
      errorMessage: true,
      createdAt: true,
    },
    orderBy: { createdAt: "asc" },
    take: 20,
  });

  for (const dm of failed) {
    if (needsNoAction(dm.errorMessage)) continue;
    if (!(await firstTime(`dm:${dm.id}`))) continue;
    await send(
      `❌ <b>DM non inviato</b>\n\n` +
        `A: @${dm.commenterName ?? "?"}\n` +
        `Commento: ${(dm.commentText ?? "").slice(0, 60)}\n` +
        `Errore: ${(dm.errorMessage ?? "nessun dettaglio").slice(0, 200)}\n\n` +
        `La finestra per rispondere a un commento è di 7 giorni: entro quel termine ` +
        `si può ancora rimediare a mano.`
    );
  }
}

async function checkOperationalErrors() {
  const events = await prisma.operationalEvent.findMany({
    where: {
      level: { in: ["ERROR", "WARNING"] },
      createdAt: { gte: new Date(Date.now() - 24 * 3600_000) },
      // Gli sweep hanno un controllo tutto loro: qui passerebbero uno per
      // campagna e riempirebbero il `take` prima di ogni altro evento.
      // Lo stesso per Redis irraggiungibile: un ERROR per ogni tentativo di
      // riconnessione del worker. Lo stato di Redis lo controlla checkRedis.
      NOT: [
        { message: { startsWith: SWEEP_MESSAGE_PREFIX } },
        redisConnectionErrorWhere,
      ],
    },
    select: { id: true, level: true, message: true, source: true },
    orderBy: { createdAt: "asc" },
    take: 20,
  });

  for (const e of events) {
    if (needsNoAction(e.message)) continue;
    if (!(await firstTime(`event:${e.id}`))) continue;
    await send(
      `${e.level === "ERROR" ? "❌" : "⚠️"} <b>${e.level} — ${e.source}</b>\n\n` +
        `${e.message.slice(0, 300)}`
    );
  }
}

/**
 * Lo sweep dei commenti: si avvisa solo se il guasto sopravvive a un giro.
 *
 * È uno stato, non un evento — fuori una volta quando comincia, una volta
 * quando rientra — perché con una notifica per campagna ogni cinque minuti il
 * canale diventa illeggibile proprio mentre qualcosa è rotto davvero.
 */
async function checkSweepFailures() {
  const events = await prisma.operationalEvent.findMany({
    where: {
      level: { in: ["ERROR", "WARNING"] },
      message: { startsWith: SWEEP_MESSAGE_PREFIX },
      createdAt: { gte: new Date(Date.now() - SWEEP_WINDOW_MS) },
    },
    select: { message: true, createdAt: true },
    orderBy: { createdAt: "asc" },
  });

  const persiste = sweepFailurePersists(
    events.map((e) => e.createdAt),
    SWEEP_PERSIST_MS
  );
  const ultimo = events[events.length - 1];

  await stateAlert(
    "sweep",
    persiste,
    `⚠️ <b>Comment sweep in errore</b>\n\n` +
      `Da più di ${Math.round(SWEEP_PERSIST_MS / 60_000)} minuti le campagne non ` +
      `riescono a leggere i commenti, quindi nessun DM parte.\n\n` +
      `Ultimo errore: ${(ultimo?.message ?? "").slice(0, 200)}`,
    `✅ <b>Comment sweep di nuovo a posto</b>\n\n` +
      `I commenti arretrati vengono ripresi dal giro successivo: la finestra ` +
      `guarda indietro di 72 ore.`
  );
}

/**
 * Redis giù: è la coda dei DM, senza nessun commento diventa un messaggio.
 *
 * Lo stato sta in memoria e non in Redis, come per gli altri avvisi, perché
 * è proprio Redis che manca: un flag lì non si potrebbe né leggere né
 * scrivere. Se questo container si riavvia durante il guasto, l'avviso arriva
 * una volta in più, che è il male minore.
 */
let redisDown = false;

async function checkRedis() {
  const ok = await redisReachable(
    () =>
      Promise.race([
        redis.ping(),
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("timeout")), REDIS_PING_TIMEOUT_MS)
        ),
      ]),
    { attempts: REDIS_ATTEMPTS, delayMs: REDIS_RETRY_MS }
  );

  if (!ok && !redisDown) {
    const minuti = Math.round(((REDIS_ATTEMPTS - 1) * REDIS_RETRY_MS) / 60_000);
    if (
      await send(
        `🔴 <b>Redis irraggiungibile</b>\n\n` +
          `Non risponde da più di ${minuti} minuti: è la coda dei DM, quindi ` +
          `finché resta giù nessun DM parte. I job già in coda sono salvi su disco.\n\n` +
          `Sul NAS: <code>sudo docker ps -a --filter name=openreply-redis</code>`
      )
    ) {
      redisDown = true;
    }
  } else if (ok && redisDown) {
    if (
      await send(
        `✅ <b>Redis di nuovo raggiungibile</b>\n\n` +
          `Il worker si ricollega da solo e riprende la coda; i commenti persi ` +
          `nel frattempo li recupera il polling.`
      )
    ) {
      redisDown = false;
    }
  }
}

async function runOnce() {
  // Each check is independent: one failing must not silence the others.
  // Redis per primo: gli altri controlli lo usano, e se manca falliscono.
  for (const [name, check] of [
    ["redis", checkRedis],
    ["webhook", checkWebhookSilence],
    ["token", checkToken],
    ["dm", checkFailedDms],
    ["eventi", checkOperationalErrors],
    ["sweep", checkSweepFailures],
  ] as const) {
    try {
      await check();
    } catch (error) {
      console.error(`[alerts] controllo ${name} fallito:`, (error as Error).message);
    }
  }
}

async function main() {
  if (!BOT_TOKEN || !CHAT_ID) {
    console.error("[alerts] TELEGRAM_BOT_TOKEN o TELEGRAM_CHAT_ID mancanti: esco");
    process.exit(1);
  }
  console.log(`[alerts] avviato, un giro ogni ${Math.round(INTERVAL_MS / 60000)} minuti`);

  await runOnce();
  setInterval(() => void runOnce(), INTERVAL_MS);
}

void main();
