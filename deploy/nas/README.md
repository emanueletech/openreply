# Deploy sul NAS UGREEN

Come questa istanza gira in self-hosting, tenuto qui perché finora esisteva **solo sul NAS**: se
quella cartella si fosse persa, l'immagine e lo stack andavano ricostruiti a memoria.

| File | Dove va sul NAS |
|---|---|
| `docker-compose.yaml` | `/volume2/docker/openreply/docker-compose.yaml` — **è il file che Compose legge**, un `.yml` accanto verrebbe ignorato in silenzio |
| `ts-serve.json` | `/volume2/docker/openreply/ts-config/serve.json` — configurazione del Funnel Tailscale, **spento dal 16/09/2026**: tenuto qui per poterlo ricostruire (vedi sotto) |

## Dischi: cosa sta dove (misurato il 17/09/2026)

Il NAS ha un NVMe nuovo come `/volume2`, e il **root di Docker è stato spostato** lì
(`/volume2/@docker`, impostato in `/etc/docker/daemon.json`). Motivo: i dischi meccanici non si
addormentavano mai perché Docker leggeva i suoi layer in continuazione, e il NAS sta in camera.

Cosa è effettivamente sull'NVMe:

| Cosa | Dove | Su cosa |
|---|---|---|
| Immagini, container, **volumi nominati** (`openreply_pgdata`, `_redisdata`, `_tsstate`) | `/volume2/@docker/...` | NVMe ✅ |
| Cartella del progetto: `docker-compose.yaml`, `.env`, `repo/`, dump SQL | `/volume2/docker/openreply/` | NVMe |

Quindi il database **è già** sull'NVMe (è un volume nominato), ed è quello che scriveva senza
sosta. La cartella del progetto invece si legge solo al build e all'avvio, non a regime.

**I comandi di questo README usano `/volume2/docker/openreply`**, che è la cartella da cui lo
stack gira davvero: verificato il 06/12/2026 con l'etichetta che Compose lascia sui container.
Prima si usava `/volume1/docker/openreply`, che dalla sera del 17/09/2026 dovrebbe essere un
collegamento alla stessa cartella; ma le note di social-poster dicono il contrario (due copie
distinte su due dischi), e un deploy fatto sulla copia sbagliata non dà errori: ricostruisce
sorgenti che nessun container usa. Nel dubbio non si deduce, si chiede a Docker:

```bash
ssh Emanuele@dxp2800-f339.local 'docker inspect openreply-web --format "{{ index .Config.Labels \"com.docker.compose.project.working_dir\" }}"'
```

Se risponde un altro percorso, vale quello, e questo README va corretto.

**Attenzione ai permessi dopo una migrazione.** Il 18/09/2026 `docker-compose.yaml` sul NAS si è
trovato `-rwx------ root root`, unico file della cartella non appartenente a `Emanuele:admin`:
illeggibile senza `sudo`, che chiede la password, quindi lo stack non era più modificabile da
remoto. Risolto con `sudo chown Emanuele:admin` e `chmod 660` sul file. Se ricapita dopo un
intervento di sistema, è la prima cosa da controllare.

Se un giorno la cartella del progetto va spostata davvero, l'ordine è: fermare lo stack, spostare
i file, correggere i permessi, ricreare i container (`docker compose up -d`, non `restart`) perché
il bind mount di `ts-config` è inciso nella configurazione del container, e solo allora aggiornare
i percorsi qui.

## Spostare dati sul NAS: `tar`, mai `rsync`

L'`rsync` di UGOS **non preserva i permessi**, senza dare errore nemmeno con `-vv`: un file `444`
copiato con `rsync -a` fra due filesystem diversi arriva `600`, il modo del file temporaneo, come
se il `chmod` finale non avvenisse. `cp -p` e `chmod` invece funzionano. Costata due ore: un root
di Docker copiato così si avvia e poi ogni container muore con `executable file not found in
$PATH` o `permission denied`.

```bash
tar --xattrs --xattrs-include='*' --numeric-owner -cf - sorgente | ( cd destinazione && tar xf - )
```

I permessi viaggiano dentro l'archivio, quindi arrivano interi.

## Come l'istanza è pubblicata: Cloudflare Tunnel, non più il Funnel

L'indirizzo pubblico è **`link.emanueletech.com`** (dal 12/12/2026; dal 30/08/2026 era
`link.printzone3d.com`, che ora fa un 301 verso il nuovo), servito da un container
`cloudflared` nello stack (token in `CLOUDFLARE_TUNNEL_TOKEN`, hostname pubblico configurato in
Cloudflare Zero Trust verso `http://web:3000`, tipo **HTTP**: dentro il tunnel il traffico è già
cifrato e mettere HTTPS darebbe 502).

**Perché non basta più il Funnel di Tailscale.** I nomi `*.ts.net` vengono bloccati da parecchi
filtri DNS, che classificano Tailscale come VPN: il router di casa non li risolveva, e un utente
in Germania ha ricevuto `ERR_NAME_NOT_RESOLVED` aprendo il link di un DM. Il difetto è subdolo
perché **per chi manda i link funziona sempre**: il destinatario semplicemente non apre nulla e
non lo dice. Un dominio proprio non ha questo problema.

`NEXTAUTH_URL` deve puntare al dominio pubblico: è quello che costruisce i link tracciati dei DM
(`lib/tracking/message.ts`). Cambiandolo, riavviare **web e worker** — i link li scrive il worker.

Il webhook di Meta (developers.facebook.com → app OpenReply → API Instagram → *Configura i webhook*)
punta a `https://link.emanueletech.com/api/webhook`. Cambiando dominio va aggiornato anche lì,
reinserendo `WEBHOOK_VERIFY_TOKEN`: Meta non segue i redirect, quindi un 301 dal vecchio dominio
non basta e i DM automatici si fermerebbero in silenzio.

Il Funnel Tailscale è rimasto acceso in parallelo per i DM già inviati, che contenevano il vecchio
indirizzo, ed è stato **spento il 16/09/2026** con `docker compose stop tailscale`. Il container e
il volume `openreply_tsstate` restano al loro posto: si riaccende con `start`.

Da spegnere è il Funnel, **mai `cloudflared`**: da lì passano i webhook di Meta, i link di ogni DM
recente e la dashboard. E prima di fermarlo va spostato chi lo usa: il servizio di pubblicazione
aveva `OPENREPLY_URL` su quell'hostname, e senza quel passaggio ogni video sarebbe uscito senza
campagna, in silenzio. I link `…ts.net/r/…` dentro i 38 DM anteriori al 30/08/2026 non si aprono
più: è il prezzo accettato dello spegnimento.
Il `Dockerfile` **non è più qui**: dal 29/08/2026 l'upstream ne pubblica uno alla radice del
repo ([#35](https://github.com/diwenne/openreply/pull/35)), pensato proprio per il self-hosting
— multi-stage, con `wget` e `scripts/` per il servizio cron. Si usa quello: una copia locale
divergente costerebbe un conflitto a ogni merge senza dare nulla in cambio.

Prima di adottarlo è stato provato sul NAS senza toccare la produzione (build in `repo-test`,
poi immagine `openreply-app:test`): Node 20.20, `wget` presente, `scripts/cron.sh` a bordo e
alias `@/…` risolti da `tsx`, che è il punto dove il worker si romperebbe.

L'unica cosa che quel Dockerfile non fa è impostare il fuso: la vecchia immagine aveva
`TZ=Europe/Rome` cucito dentro. Ora **il fuso lo passa il compose** (`TZ` fra le `environment`
dei servizi), verificato che l'immagine lo rispetti.

Questi file **non contengono segreti**: i valori arrivano tutti da `.env`, che resta fuori dal repo
(vedi `.env.example` per l'elenco e a cosa serve ciascuna variabile).

## Quello che il repo non può contenere

`.env` sul NAS ha le chiavi vere. Una in particolare non è sostituibile:

**`ENCRYPTION_KEY` cifra il token Instagram dentro il database.** Un dump SQL contiene il token
cifrato, quindi un ripristino *senza quella chiave* restituisce un database in cui l'account
Instagram non funziona più e va riconnesso da capo via OAuth. Un backup del database senza
`ENCRYPTION_KEY` è un backup incompleto.

Il `.env` va quindi tenuto in una copia cifrata **fuori dal NAS** (archivio AES-256 su un
servizio cloud), insieme al `Dockerfile` e al compose qui sopra. La password va nel gestore di
password: senza, l'archivio non serve a niente.

## Aggiornare l'istanza (deploy)

Fatto così il 06/12/2026, per il merge di upstream che portava una migrazione. Un passo alla volta,
dal Mac: ognuno dice cosa deve stampare, e non si va avanti se non lo stampa.

**1. Backup del database**, prima che la migrazione lo tocchi (all'avvio `web` lancia
`prisma migrate deploy` da solo). Un dump di 1,1 MB compresso al 06/12/2026: uno di pochi byte
vuol dire che `pg_dump` è fallito.

```bash
ssh -t Emanuele@dxp2800-f339.local 'cd /volume2/docker/openreply && sudo docker exec openreply-postgres pg_dump -U openreply openreply | gzip > backup-pre-deploy-AAAAMMGG.sql.gz && ls -lh backup-pre-deploy-AAAAMMGG.sql.gz'
```

**2. Sorgenti del commit da pubblicare.** Sul NAS non c'è git. Il fork è pubblico, quindi
l'archivio si scarica da GitHub fissato sul commit verificato, senza dipendere da com'è la copia
sul Mac (in alternativa, da un clone: `git archive --format=tar.gz -o /tmp/src.tgz <commit>`):

```bash
curl -fsSL -o /tmp/src.tgz https://github.com/emanueletech/openreply/archive/<commit>.tar.gz
scp -O /tmp/src.tgz Emanuele@dxp2800-f339.local:/volume2/docker/openreply/
```

**3. Estrarre in una cartella pulita, non sopra `repo/`.** Estratto sopra, un file che il commit ha
eliminato resta lì e finisce nella build; la cartella vecchia invece si tiene accanto per tornare
indietro. `--strip-components=1` toglie la cartella `openreply-<commit>/` che GitHub mette in cima
all'archivio (non serve con `git archive`, che non la mette):

```bash
ssh Emanuele@dxp2800-f339.local 'cd /volume2/docker/openreply && mv repo repo.old-AAAAMMGG && mkdir repo && tar xzf src.tgz -C repo --strip-components=1 && rm src.tgz && ls repo | head -20'
```

**4. Build e avvio.** `sudo` chiede la password, quindi `ssh -t`:

```bash
ssh -t Emanuele@dxp2800-f339.local 'cd /volume2/docker/openreply && sudo docker compose up -d --build'
```

**5. Verifica.** Tutti i container `Up`, nel log di `web` `All migrations have been successfully
applied` (o `No pending migrations`) e `Ready`, nel worker `[DM Worker] Started`, e da fuori
`https://link.emanueletech.com/login` deve rispondere 200:

```bash
ssh -t Emanuele@dxp2800-f339.local 'cd /volume2/docker/openreply && sudo docker compose ps --format "table {{.Name}}\t{{.Status}}" && sudo docker logs --tail 15 openreply-web && sudo docker logs --tail 15 openreply-worker'
```

`cloudflared`, `postgres` e `redis` non vengono ricreati se la loro immagine non cambia: il loro
"Up da settimane" è normale.

**Tornare indietro**, se qualcosa non va:

```bash
ssh -t Emanuele@dxp2800-f339.local 'cd /volume2/docker/openreply && rm -rf repo && mv repo.old-AAAAMMGG repo && sudo docker compose up -d --build'
```

Una migrazione che aggiunge colonne non va annullata: il codice vecchio le ignora. Il dump serve
se una migrazione ha cambiato o tolto dati. Quando la versione nuova ha mandato i suoi DM senza
problemi, `repo.old-*` si cancella.

L'avviso `** WARNING: connection is not using a post-quantum key exchange algorithm` che `ssh`
stampa a ogni collegamento riguarda il server SSH del NAS, non il deploy.

## Ricostruire lo stack da zero

```bash
# 1. sorgenti in repo/, come ai passi 2 e 3 sopra (senza il mv: repo/ non c'è ancora)

# 2. i due file qui sopra al loro posto, poi il .env ripristinato dalla copia cifrata

# 3. build e avvio
ssh -t Emanuele@dxp2800-f339.local 'cd /volume2/docker/openreply && sudo docker compose up -d --build'
```

Attenzione al nome del progetto Compose: deve restare **`openreply`**, altrimenti Docker crea
volumi nuovi e vuoti — database azzerato.
