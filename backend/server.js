import cluster from "node:cluster";
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";

const { Pool } = pg;
const app = express();
const port = Number(process.env.PORT || 3000);
const workspaceSecret = process.env.WORKSPACE_SECRET;
const cookieName = "shortly_workspace";
const instanceId = (process.env.INSTANCE_ID || process.env.HOSTNAME || `host-${randomUUID()}`).slice(0, 32);
const workerId = process.env.WORKER_ID || `worker-${instanceId}-${process.pid}`;
const minWorkers = Number(process.env.MIN_WORKERS_PER_CONTAINER || 1);
const maxWorkers = Number(process.env.MAX_WORKERS_PER_CONTAINER || 4);
const scaleUpInFlightPerWorker = Number(process.env.SCALE_UP_IN_FLIGHT_PER_WORKER || 8);
const codeAlphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const codePattern = /^[A-Za-z0-9]{6}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const appDirectory = path.dirname(fileURLToPath(import.meta.url));
const publicDirectory = path.resolve(process.env.PUBLIC_DIRECTORY || path.join(appDirectory, "public"));

if (!workspaceSecret) {
  throw new Error("WORKSPACE_SECRET must be set");
}
if (!Number.isInteger(minWorkers) || minWorkers < 1 || !Number.isInteger(maxWorkers) || maxWorkers < minWorkers || maxWorkers > 16) {
  throw new Error("Worker limits must satisfy 1 <= MIN_WORKERS_PER_CONTAINER <= MAX_WORKERS_PER_CONTAINER <= 16");
}
if (!Number.isInteger(scaleUpInFlightPerWorker) || scaleUpInFlightPerWorker < 1) {
  throw new Error("SCALE_UP_IN_FLIGHT_PER_WORKER must be a positive integer");
}

const pool = new Pool({
  host: process.env.PGHOST || "localhost",
  port: Number(process.env.PGPORT || 5432),
  database: process.env.PGDATABASE || "shortly",
  user: process.env.PGUSER || "shortly",
  password: process.env.PGPASSWORD || "shortly_dev_password",
  max: 10
});

app.disable("x-powered-by");
app.use(express.json({ limit: "8kb" }));

let activeRedirects = 0;
let workerEnabled = true;
app.use((request, response, next) => {
  if (request.method !== "GET" || !request.path.startsWith("/s/")) return next();

  activeRedirects += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeRedirects = Math.max(0, activeRedirects - 1);
  };
  response.once("finish", release);
  response.once("close", release);
  next();
});

function signWorkspaceId(workspaceId) {
  return createHmac("sha256", workspaceSecret).update(workspaceId).digest("base64url");
}

function readWorkspaceId(request) {
  const cookieHeader = request.headers.cookie || "";
  const cookie = cookieHeader.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`));
  if (!cookie) return null;

  const token = cookie.slice(cookieName.length + 1);
  const separator = token.lastIndexOf(".");
  if (separator === -1) return null;

  const workspaceId = token.slice(0, separator);
  const signature = token.slice(separator + 1);
  if (!uuidPattern.test(workspaceId) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;

  const expected = Buffer.from(signWorkspaceId(workspaceId), "base64url");
  const supplied = Buffer.from(signature, "base64url");
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return null;
  return workspaceId;
}

function getWorkspaceId(request, response) {
  const existingId = readWorkspaceId(request);
  if (existingId) return existingId;

  const workspaceId = randomUUID();
  const cookieParts = [
    `${cookieName}=${workspaceId}.${signWorkspaceId(workspaceId)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=31536000"
  ];
  if (process.env.COOKIE_SECURE === "true") cookieParts.push("Secure");
  response.append("Set-Cookie", cookieParts.join("; "));
  return workspaceId;
}

function createShortCode() {
  const bytes = randomBytes(6);
  return Array.from(bytes, (byte) => codeAlphabet[byte % codeAlphabet.length]).join("");
}

function encodeCursor(row) {
  return Buffer.from(JSON.stringify({ createdAt: row.created_at.toISOString(), code: row.code })).toString("base64url");
}

function decodeCursor(value) {
  if (typeof value !== "string" || value.length > 200) return null;

  try {
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    const createdAt = new Date(cursor.createdAt);
    if (!codePattern.test(cursor.code) || Number.isNaN(createdAt.getTime())) return null;
    return { createdAt: createdAt.toISOString(), code: cursor.code };
  } catch {
    return null;
  }
}

function serializeLink(row) {
  const target = new URL(row.target_url);
  return {
    code: row.code,
    name: target.hostname.replace(/^www\./i, ""),
    originalUrl: row.target_url,
    clicks: Number(row.clicks),
    createdAt: new Date(row.created_at).toISOString()
  };
}

async function initializeDatabase() {
  const client = await pool.connect();
  const schemaLockId = 73102026;
  try {
    await client.query("SELECT pg_advisory_lock($1)", [schemaLockId]);
    await client.query(`
    CREATE TABLE IF NOT EXISTS links (
      code VARCHAR(6) PRIMARY KEY,
      owner_id UUID NOT NULL,
      target_url TEXT NOT NULL CHECK (char_length(target_url) <= 2048),
      clicks BIGINT NOT NULL DEFAULT 0 CHECK (clicks >= 0),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
    await client.query(`
    CREATE INDEX IF NOT EXISTS links_owner_created_idx
    ON links (owner_id, created_at DESC, code DESC)
  `);
    await client.query(`
    CREATE TABLE IF NOT EXISTS link_click_events (
      id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
      link_code VARCHAR(6) NOT NULL REFERENCES links (code) ON DELETE CASCADE,
      owner_id UUID NOT NULL,
      worker_id VARCHAR(64) NOT NULL,
      clicked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
    await client.query(`
    ALTER TABLE link_click_events
    ADD COLUMN IF NOT EXISTS worker_id VARCHAR(64) NOT NULL DEFAULT 'legacy'
  `);
    await client.query(`
    CREATE INDEX IF NOT EXISTS link_click_events_owner_clicked_idx
    ON link_click_events (owner_id, clicked_at DESC)
  `);
    await client.query(`
    CREATE TABLE IF NOT EXISTS app_workers (
      worker_id VARCHAR(64) PRIMARY KEY,
      instance_id VARCHAR(32) NOT NULL DEFAULT 'legacy',
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      active_redirects INTEGER NOT NULL DEFAULT 0 CHECK (active_redirects >= 0),
      redirects_served BIGINT NOT NULL DEFAULT 0 CHECK (redirects_served >= 0)
    )
  `);
    await client.query(`
    ALTER TABLE app_workers
    ADD COLUMN IF NOT EXISTS instance_id VARCHAR(32) NOT NULL DEFAULT 'legacy'
  `);
    await client.query(`
    ALTER TABLE app_workers
    ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE
  `);
    await client.query(`
    ALTER TABLE app_workers
    ADD COLUMN IF NOT EXISTS active_redirects INTEGER NOT NULL DEFAULT 0
  `);
  } finally {
    try {
      await client.query("SELECT pg_advisory_unlock($1)", [schemaLockId]);
    } finally {
      client.release();
    }
  }
}

async function updateWorkerHeartbeat() {
  const result = await pool.query(
    `INSERT INTO app_workers (worker_id, instance_id, last_seen_at, active_redirects)
     VALUES ($1, $2, NOW(), $3)
     ON CONFLICT (worker_id) DO UPDATE
     SET instance_id = EXCLUDED.instance_id,
         last_seen_at = EXCLUDED.last_seen_at,
         active_redirects = EXCLUDED.active_redirects
     RETURNING enabled`,
    [workerId, instanceId, activeRedirects]
  );
  workerEnabled = result.rows[0].enabled;
}

app.get("/api/health", async (_request, response) => {
  await pool.query("SELECT 1");
  response.json({ status: "ok" });
});

app.get("/api/workers", async (_request, response) => {
  const result = await pool.query(
    `SELECT worker_id, instance_id, last_seen_at, enabled, active_redirects, redirects_served,
            CASE
              WHEN last_seen_at < NOW() - INTERVAL '8 seconds' THEN 'offline'
              WHEN enabled THEN 'active'
              ELSE 'paused'
            END AS status
     FROM app_workers
    WHERE last_seen_at >= NOW() - INTERVAL '60 seconds'
     ORDER BY worker_id`
  );
  const workers = result.rows.map((row) => ({
      workerId: row.worker_id,
      instanceId: row.instance_id,
      lastSeenAt: new Date(row.last_seen_at).toISOString(),
      enabled: row.enabled,
      status: row.status,
      activeRedirects: Number(row.active_redirects),
      redirectsServed: Number(row.redirects_served)
    }));
  const instances = [...new Set(workers.filter((worker) => worker.status !== "offline").map((worker) => worker.instanceId))]
    .map((currentInstanceId) => {
      const instanceWorkers = workers.filter((worker) => worker.instanceId === currentInstanceId && worker.status !== "offline");
      return {
        instanceId: currentInstanceId,
        workerCount: instanceWorkers.length,
        minWorkers,
        maxWorkers
      };
    });

  response.json({
    workers,
    instances,
    instanceId,
    minWorkers,
    maxWorkers,
    autoscaling: true
  });
});

app.post("/api/workers/:workerId/state", async (request, response) => {
  const { workerId: targetWorkerId } = request.params;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(targetWorkerId)) {
    return response.status(400).json({ error: "invalid worker id" });
  }
  if (typeof request.body?.enabled !== "boolean") {
    return response.status(400).json({ error: "enabled must be a boolean" });
  }

  const result = await pool.query(
    `UPDATE app_workers
     SET enabled = $2
     WHERE worker_id = $1 AND last_seen_at >= NOW() - INTERVAL '8 seconds'
     RETURNING worker_id, enabled`,
    [targetWorkerId, request.body.enabled]
  );
  if (result.rowCount === 0) {
    return response.status(409).json({ error: "worker is not currently running" });
  }

  if (targetWorkerId === workerId) workerEnabled = result.rows[0].enabled;
  response.json({ workerId: result.rows[0].worker_id, enabled: result.rows[0].enabled });
});

app.post("/api/workers/scale", async (request, response) => {
  if (request.body?.delta !== 1 && request.body?.delta !== -1) {
    return response.status(400).json({ error: "delta must be 1 or -1" });
  }
  if (typeof request.body?.instanceId !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(request.body.instanceId)) {
    return response.status(400).json({ error: "a valid instanceId is required" });
  }
  if (request.body.instanceId !== instanceId) {
    return response.json({ applied: false, instanceId });
  }

  try {
    response.json({ ...(await requestWorkerScale(request.body.delta)), applied: true });
  } catch (error) {
    response.status(error.status || 503).json({ error: error.message || "could not change worker count" });
  }
});

app.get("/api/links", async (request, response) => {
  const limit = Number(request.query.limit ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    return response.status(400).json({ error: "limit must be between 1 and 100" });
  }

  let cursor = null;
  if (request.query.cursor !== undefined) {
    cursor = decodeCursor(request.query.cursor);
    if (!cursor) return response.status(400).json({ error: "invalid cursor" });
  }

  const ownerId = getWorkspaceId(request, response);
  const result = cursor
    ? await pool.query(
      `SELECT code, target_url, clicks, created_at
       FROM links
       WHERE owner_id = $1 AND (created_at, code) < ($2::timestamptz, $3::varchar)
       ORDER BY created_at DESC, code DESC
       LIMIT $4`,
      [ownerId, cursor.createdAt, cursor.code, limit + 1]
    )
    : await pool.query(
      `SELECT code, target_url, clicks, created_at
       FROM links
       WHERE owner_id = $1
       ORDER BY created_at DESC, code DESC
       LIMIT $2`,
      [ownerId, limit + 1]
    );

  const hasMore = result.rows.length > limit;
  const page = result.rows.slice(0, limit);
  response.json({
    links: page.map(serializeLink),
    nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null
  });
});

app.get("/api/analytics", async (request, response) => {
  const rawCodes = request.query.codes ?? "";
  if (typeof rawCodes !== "string") {
    return response.status(400).json({ error: "codes must be a comma-separated list" });
  }

  const codes = rawCodes === "" ? [] : rawCodes.split(",");
  if (codes.length > 100 || codes.some((code) => !codePattern.test(code))) {
    return response.status(400).json({ error: "codes must contain up to 100 valid short codes" });
  }

  const ownerId = getWorkspaceId(request, response);
  const [summary, timeline, linkClicks] = await Promise.all([
    pool.query(
      `SELECT COUNT(*)::int AS link_count, COALESCE(SUM(clicks), 0)::text AS total_clicks
       FROM links
       WHERE owner_id = $1`,
      [ownerId]
    ),
    pool.query(
      `SELECT FLOOR(EXTRACT(EPOCH FROM clicked_at) / 2) * 2 AS bucket_start,
              COUNT(*)::int AS clicks
       FROM link_click_events
       WHERE owner_id = $1 AND clicked_at >= NOW() - INTERVAL '60 seconds'
       GROUP BY bucket_start
       ORDER BY bucket_start`,
      [ownerId]
    ),
    codes.length > 0
      ? pool.query(
        `SELECT code, clicks
         FROM links
         WHERE owner_id = $1 AND code = ANY($2::varchar[])`,
        [ownerId, codes]
      )
      : Promise.resolve({ rows: [] })
  ]);

  response.json({
    totalLinks: Number(summary.rows[0].link_count),
    totalClicks: Number(summary.rows[0].total_clicks),
    timeline: timeline.rows.map((row) => ({
      bucketStart: Number(row.bucket_start),
      clicks: Number(row.clicks)
    })),
    linkClicks: linkClicks.rows.map((row) => ({ code: row.code, clicks: Number(row.clicks) }))
  });
});

app.post("/api/links", async (request, response) => {
  const submittedUrl = request.body?.url;
  if (typeof submittedUrl !== "string" || submittedUrl.trim().length === 0) {
    return response.status(400).json({ error: "url is required" });
  }

  const trimmedUrl = submittedUrl.trim();
  if (trimmedUrl.length > 2048) {
    return response.status(400).json({ error: "url must be 2048 characters or fewer" });
  }

  let target;
  try {
    target = new URL(trimmedUrl);
  } catch {
    return response.status(400).json({ error: "url must be a complete URL" });
  }

  if (!new Set(["http:", "https:"]).has(target.protocol)) {
    return response.status(400).json({ error: "only http and https URLs are supported" });
  }

  const ownerId = getWorkspaceId(request, response);
  let createdRow;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const result = await pool.query(
        `INSERT INTO links (code, owner_id, target_url)
         VALUES ($1, $2, $3)
         RETURNING code, target_url, clicks, created_at`,
        [createShortCode(), ownerId, target.href]
      );
      createdRow = result.rows[0];
      break;
    } catch (error) {
      if (error.code !== "23505") throw error;
    }
  }

  if (!createdRow) {
    return response.status(503).json({ error: "could not generate a unique short code; try again" });
  }
  response.status(201).json({ link: serializeLink(createdRow) });
});

app.get("/s/:code", async (request, response) => {
  if (!workerEnabled) return response.status(503).send("Worker paused");

  const { code } = request.params;
  if (!codePattern.test(code)) return response.status(404).send("Link not found");

  const result = await pool.query(
    `WITH worker_state AS (
       SELECT enabled FROM app_workers WHERE worker_id = $2
     ), updated AS (
       UPDATE links
       SET clicks = clicks + 1
       WHERE code = $1 AND COALESCE((SELECT enabled FROM worker_state), FALSE)
       RETURNING code, owner_id, target_url
     ), recorded AS (
       INSERT INTO link_click_events (link_code, owner_id, worker_id)
       SELECT code, owner_id, $2 FROM updated
       RETURNING link_code
     ), counted AS (
       INSERT INTO app_workers (worker_id, instance_id, last_seen_at, active_redirects, redirects_served)
       SELECT $2, $3, NOW(), $4, 1 FROM updated
       ON CONFLICT (worker_id) DO UPDATE
       SET instance_id = EXCLUDED.instance_id,
           last_seen_at = NOW(),
           active_redirects = EXCLUDED.active_redirects,
           redirects_served = app_workers.redirects_served + 1
       RETURNING worker_id
     )
     SELECT target_url FROM updated`,
    [code, workerId, instanceId, activeRedirects]
  );
  if (result.rowCount === 0) {
    const state = await pool.query("SELECT enabled FROM app_workers WHERE worker_id = $1", [workerId]);
    if (state.rows[0] && !state.rows[0].enabled) return response.status(503).send("Worker paused");
    return response.status(404).send("Link not found");
  }
  response.redirect(302, result.rows[0].target_url);
});

app.use("/api", (_request, response) => {
  response.status(404).json({ error: "API route not found" });
});

app.use(express.static(publicDirectory));

app.use((error, _request, response, next) => {
  if (response.headersSent) return next(error);
  if (error.type === "entity.too.large") {
    return response.status(413).json({ error: "request body is too large" });
  }
  if (error instanceof SyntaxError && error.status === 400 && "body" in error) {
    return response.status(400).json({ error: "invalid JSON body" });
  }
  console.error(error);
  response.status(500).json({ error: "internal server error" });
});

async function startServer() {
  await initializeDatabase();
  await updateWorkerHeartbeat();
  const heartbeatTimer = setInterval(() => {
    updateWorkerHeartbeat().catch((error) => console.error("Worker heartbeat failed:", error));
  }, 2000);
  heartbeatTimer.unref();
  const metricsTimer = cluster.isWorker && process.send
    ? setInterval(() => {
      if (!process.connected || !process.send) return;
      process.send({ type: "worker_metrics", activeRedirects, enabled: workerEnabled }, (error) => {
        if (error && process.connected) console.error("Worker metrics IPC failed:", error.message);
      });
    }, 500)
    : null;
  metricsTimer?.unref();

  const server = app.listen(port, "0.0.0.0", () => {
    console.info(`Shortly listening on port ${port}`);
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(heartbeatTimer);
    if (metricsTimer) clearInterval(metricsTimer);

    const forceExitTimer = setTimeout(() => process.exit(0), 4000);
    forceExitTimer.unref();
    const finishShutdown = () => {
      pool.end().catch((error) => console.error("Could not close worker database pool:", error.message))
        .finally(() => process.exit(0));
    };

    if (server.listening) server.close(finishShutdown);
    else finishShutdown();
  };

  if (cluster.isWorker) cluster.worker.once("disconnect", shutdown);
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, shutdown);
  }
}

const pendingScaleRequests = new Map();
if (cluster.isWorker) {
  process.on("message", (message) => {
    if (message?.type !== "worker_scale_result") return;
    const pending = pendingScaleRequests.get(message.requestId);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingScaleRequests.delete(message.requestId);
    if (message.error) pending.reject(Object.assign(new Error(message.error), { status: message.status || 503 }));
    else pending.resolve(message.result);
  });
}

function requestWorkerScale(delta) {
  if (!cluster.isWorker || !process.send) {
    return Promise.reject(Object.assign(new Error("worker scaling is unavailable"), { status: 503 }));
  }

  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingScaleRequests.delete(requestId);
      reject(Object.assign(new Error("worker scaler did not respond"), { status: 503 }));
    }, 5000);
    pendingScaleRequests.set(requestId, { resolve, reject, timer });
    process.send({ type: "scale_worker_pool", requestId, delta }, (error) => {
      if (!error) return;
      clearTimeout(timer);
      pendingScaleRequests.delete(requestId);
      reject(Object.assign(new Error("could not contact worker scaler"), { status: 503 }));
    });
  });
}

function startWorkerPool() {
  let desiredWorkers = minWorkers;
  let overloadedSamples = 0;
  let idleSeconds = 0;
  const loads = new Map();
  const workerIds = new Map();

  const liveWorkers = () => Object.values(cluster.workers || {}).filter((worker) => worker && !worker.isDead());

  function spawnWorker() {
    const childWorkerId = `worker-${instanceId}-${randomBytes(4).toString("hex")}`;
    const worker = cluster.fork({ INSTANCE_ID: instanceId, WORKER_ID: childWorkerId });
    loads.set(worker.id, { activeRedirects: 0, enabled: true });
    workerIds.set(worker.id, childWorkerId);
    worker.once("exit", () => {
      loads.delete(worker.id);
      const exitedWorkerId = workerIds.get(worker.id);
      workerIds.delete(worker.id);
      if (exitedWorkerId) {
        pool.query(
          "UPDATE app_workers SET last_seen_at = NOW() - INTERVAL '1 minute' WHERE worker_id = $1",
          [exitedWorkerId]
        ).catch((error) => console.error("Could not mark worker offline:", error.message));
      }
      if (liveWorkers().length < desiredWorkers) {
        const replacementTimer = setTimeout(spawnWorker, 250);
        replacementTimer.unref();
      }
    });
    return worker;
  }

  async function scaleTo(target, excludedWorkerId = null) {
    if (target < minWorkers || target > maxWorkers) {
      throw Object.assign(new Error(`worker pool must stay between ${minWorkers} and ${maxWorkers}`), { status: 409 });
    }

    const current = liveWorkers();
    if (target < current.length) {
      const candidates = current
        .filter((worker) => worker.id !== excludedWorkerId)
        .sort((first, second) => (loads.get(first.id)?.activeRedirects || 0) - (loads.get(second.id)?.activeRedirects || 0));
      const toDrain = current.length - target;
      if (candidates.length < toDrain) {
        throw Object.assign(new Error("cannot remove the worker handling this request"), { status: 409 });
      }
      desiredWorkers = target;
      const retiringWorkers = candidates.slice(0, toDrain);
      const retiringWorkerIds = retiringWorkers.map((worker) => workerIds.get(worker.id)).filter(Boolean);
      await Promise.all(retiringWorkers.map((worker) => new Promise((resolve) => {
        if (worker.isDead()) return resolve();
        const killTimer = setTimeout(() => {
          if (!worker.isDead()) worker.kill();
        }, 5000);
        killTimer.unref();
        worker.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
        worker.disconnect();
      })));
      if (retiringWorkerIds.length > 0) {
        await pool.query(
          "UPDATE app_workers SET last_seen_at = NOW() - INTERVAL '1 minute' WHERE worker_id = ANY($1::varchar[])",
          [retiringWorkerIds]
        );
      }
    } else {
      desiredWorkers = target;
      while (liveWorkers().length < desiredWorkers) spawnWorker();
    }

    return {
      instanceId,
      desiredWorkers,
      currentWorkers: liveWorkers().length,
      minWorkers,
      maxWorkers,
      autoscaling: true
    };
  }

  cluster.on("message", (worker, message) => {
    if (message?.type === "worker_metrics") {
      loads.set(worker.id, {
        activeRedirects: Number(message.activeRedirects) || 0,
        enabled: Boolean(message.enabled)
      });
      return;
    }
    if (message?.type !== "scale_worker_pool") return;

    const sendResult = (payload) => {
      if (!worker.isConnected() || worker.isDead()) return;
      worker.send({ type: "worker_scale_result", requestId: message.requestId, ...payload }, (error) => {
        if (error && worker.isConnected()) console.error("Worker scale IPC failed:", error.message);
      });
    };

    scaleTo(desiredWorkers + message.delta, worker.id)
      .then((result) => sendResult({ result }))
      .catch((error) => sendResult({ error: error.message, status: error.status }));
  });

  for (let count = 0; count < minWorkers; count += 1) spawnWorker();

  const scalerTimer = setInterval(() => {
    const workers = liveWorkers();
    const availableLoads = workers.map((worker) => loads.get(worker.id)).filter((load) => load?.enabled);
    const totalInFlight = availableLoads.reduce((total, load) => total + load.activeRedirects, 0);

    if (availableLoads.length > 0 && totalInFlight >= availableLoads.length * scaleUpInFlightPerWorker) {
      overloadedSamples += 1;
    } else {
      overloadedSamples = 0;
    }

    if (overloadedSamples >= 2 && workers.length < maxWorkers) {
      scaleTo(workers.length + 1).catch((error) => console.error("Could not scale worker pool up:", error.message));
      overloadedSamples = 0;
      idleSeconds = 0;
    } else if (totalInFlight === 0 && workers.length > minWorkers) {
      idleSeconds += 1;
      if (idleSeconds >= 15) {
        scaleTo(workers.length - 1).catch((error) => console.error("Could not scale worker pool down:", error.message));
        idleSeconds = 0;
      }
    } else {
      idleSeconds = 0;
    }
  }, 1000);
  scalerTimer.unref();

  console.info(`Worker pool ${instanceId}: ${minWorkers}-${maxWorkers} processes, auto-scale threshold ${scaleUpInFlightPerWorker} in-flight redirects per worker`);

  const shutdown = () => {
    clearInterval(scalerTimer);
    const forceKillTimer = setTimeout(() => {
      for (const worker of liveWorkers()) worker.kill();
    }, 5000);
    forceKillTimer.unref();
    cluster.disconnect(() => {
      clearTimeout(forceKillTimer);
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (cluster.isPrimary) {
  startWorkerPool();
} else {
  startServer().catch((error) => {
    console.error("Could not start Shortly:", error);
    process.exitCode = 1;
  });
}