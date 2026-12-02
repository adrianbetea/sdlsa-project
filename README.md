# Shortly — Scalable Link Shortener with Live Click Counters

A minimalist, high-throughput URL shortener built for **System Design for Large-Scale and Distributed Applications (SDLDA)**.

On the surface, it is a simple single-page web app: paste a long URL, get a short link, and watch its click counter update in real time. Underneath, it implements horizontal scaling, multi-layer caching, distributed rate limiting, idempotent writes, database replication/sharding, asynchronous event processing, and automated `k6` load & chaos benchmarks.

---

## 1. What the App Does

1. **Shorten a URL:** Users submit a long URL (`POST /api/links`) and receive a short code (e.g., `/s/a9F3k2`).
2. **Ultra-Fast Redirects:** Visiting `GET /s/:code` redirects (`302 Found`) to the target URL in `< 2 ms` via edge and in-memory caches.
3. **Live Click Dashboard:** Users view their links (cursor-paginated) and watch click counts increment in real time over WebSockets, synchronized across all backend replicas.
4. **Async Enrichment & Analytics:** Background workers record detailed click events and asynchronously fetch metadata (page `<title>` / QR code) without slowing down user requests.

---

## 2. High-Level Architecture

```text
                        ┌─────────────────────────────┐
   Browser / k6 ──────▶ │   Nginx (Edge Cache / CDN)   │ :8085 (HTTP/2, static, edge cache)
                        └──────────────┬──────────────┘
                                       ▼
                        ┌─────────────────────────────┐
                        │  HAProxy (L7 Load Balancer) │ :8080 (leastconn, /health, redispatch)
                        └──────────────┬──────────────┘
                                       │
              ┌────────────────────────┼────────────────────────┐
              ▼                        ▼                        ▼
       ┌─────────────┐          ┌─────────────┐          ┌─────────────┐
       │ app replica │          │ app replica │          │ app replica │  (Stateless Node.js)
       └──────┬──────┘          └──────┬──────┘          └──────┬──────┘
              └────────────────────────┼────────────────────────┘
                                       │
       ┌───────────────────┬───────────┴──────────┬─────────────────────┐
       ▼                   ▼                      ▼                     ▼
┌─────────────┐    ┌───────────────┐      ┌──────────────┐      ┌───────────────┐
│    Redis    │    │  PostgreSQL   │      │ Kafka / RMQ  │      │    MongoDB    │
│             │    │               │      │   + Lambda   │      │ (Sharded Log) │
│ • cache     │    │ • primary (W) │      │ • click stream│     │ • click events│
│ • counters  │    │ • replica (R) │      │ • QR / title │      │ • hashed key  │
│ • rate limit│    └───────────────┘      └──────────────┘      └───────────────┘
│ • idempotency
│ • WS pub/sub│
└─────────────┘

## 3. Run the First Backend

The initial backend uses Node.js cluster workers behind Nginx and PostgreSQL. It supports link creation, cursor-paginated listing, and HTTP redirects with atomic click counts. A signed, anonymous browser-workspace cookie keeps each browser's link list separate; accounts and cross-device access are not included yet.

```bash
docker compose up --build -d
```

Open <http://localhost:3000>. Links persist in the `shortly-postgres-data` volume. `docker compose down` stops the services without removing that data.

To run three API replicas behind the same Nginx entry point:

```bash
docker compose up --build --scale app=3 -d
```

Each API container starts one worker by default and automatically starts more when concurrent redirects stay above the configured threshold. It scales idle workers back down after 15 seconds, but never below the configured minimum. Defaults are 1 to 4 workers per container, scaling up at 8 in-flight redirects per enabled worker. Set `MIN_WORKERS_PER_CONTAINER`, `MAX_WORKERS_PER_CONTAINER`, and `SCALE_UP_IN_FLIGHT_PER_WORKER` in `.env` to tune the demo. The dashboard's `+` and `−` controls add or remove a Node worker; `Pause` and `Resume` temporarily remove a worker from redirect handling. These controls are only exposed on the localhost-bound demo proxy.

Compose scaling still changes the number of API containers manually; it does not automatically create containers. The Node cluster autoscaler operates inside each container. Production container-level metric autoscaling would need an orchestrator such as Kubernetes or Docker Swarm.

After creating a link in the app, generate a small local demo of redirect traffic:

```bash
./scripts/generate-traffic.sh -l http://localhost:3000/s/YOUR_CODE
```

The script sends 20 requests by default. `-n` accepts a positive integer up to 18 digits with no 10,000-request ceiling; `-j` sets 1 to 50 parallel requests (default 20). It streams requests in batches, only accepts `localhost` or `127.0.0.1` links, and does not follow redirects to their destinations. The concurrency cap is intentional: a large `-n` value is the total request count, with at most 50 in flight at a time.

The desktop dashboard keeps links, the graph, and worker status in one viewport; on smaller screens it stacks sections and allows normal scrolling. It refreshes click totals and worker status every 1.5 seconds and plots two-second click buckets over the last minute.

Use the worker table's Pause and Resume buttons to stop or restore redirect handling for an existing replica. Paused replicas remain running so they can report status and be resumed; Nginx retries traffic on another replica. These dashboard controls are for the localhost demo and do not stop Docker containers. Bring an offline container back with Docker Compose.

Scale the API replica count manually with `docker compose up --build --scale app=3 -d`, replacing `3` with the number of workers you want. Nginx distributes incoming requests across active replicas. Docker Compose does not autoscale from traffic metrics.

The local Compose credentials are for development only. Copy `.env.example` to `.env` and replace `POSTGRES_PASSWORD` and `WORKSPACE_SECRET` before using this beyond a local demo. Set `COOKIE_SECURE=true` when serving over HTTPS.