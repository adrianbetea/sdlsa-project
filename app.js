const STORAGE_KEY = "shortly.links.preview.v2";
const codeAlphabet = "23456789abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ";

const form = document.querySelector("#shorten-form");
const destinationInput = document.querySelector("#destination-url");
const searchInput = document.querySelector("#link-search");
const searchTools = document.querySelector("#link-tools");
const rowsElement = document.querySelector("#link-rows");
const emptyState = document.querySelector("#empty-state");
const noMatchingLinks = document.querySelector("#no-matching-links");
const linksTable = document.querySelector("#links-table-wrap");
const linkCountElement = document.querySelector("#link-count");
const resultPanel = document.querySelector("#short-result");
const generatedLink = document.querySelector("#generated-link");
const copyGeneratedButton = document.querySelector("#copy-generated");
const toast = document.querySelector("#toast");
const analytics = document.querySelector("#analytics");
const noClicks = document.querySelector("#no-clicks");
const loadMoreWrap = document.querySelector("#load-more-wrap");
const loadMoreButton = document.querySelector("#load-more-button");
const workerRows = document.querySelector("#worker-rows");
const workerEmpty = document.querySelector("#worker-empty");
const workerLoadGraph = document.querySelector("#worker-load-graph");
const addWorkerButton = document.querySelector("#add-worker");
const removeWorkerButton = document.querySelector("#remove-worker");

let links = [];
let nextCursor = null;
let workerInstances = [];
let toastTimer;
let analyticsRequestInFlight = false;

function makeShortUrl(code) {
  return new URL(`/s/${code}`, window.location.origin).href;
}

async function readResponse(response) {
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status}).`);
  return payload;
}

async function loadLinks({ cursor = null, append = false } = {}) {
  loadMoreButton.disabled = true;
  try {
    const query = new URLSearchParams({ limit: "50" });
    if (cursor) query.set("cursor", cursor);
    const payload = await readResponse(await fetch(`/api/links?${query}`));
    if (!Array.isArray(payload.links)) throw new Error("The server returned an invalid link list.");

    links = append ? [...links, ...payload.links] : payload.links;
    nextCursor = payload.nextCursor || null;
    renderDashboard();
    refreshAnalytics();
  } catch (error) {
    if (!append) {
      links = [];
      nextCursor = null;
      renderDashboard();
    }
    showToast(error.message || "Could not load links.");
  } finally {
    loadMoreButton.disabled = false;
    loadMoreWrap.hidden = !nextCursor;
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[character]);
}

function formatNumber(value) {
  return new Intl.NumberFormat("en").format(value);
}

function formatCreatedAt(timestamp) {
  const createdAt = new Date(timestamp);
  const elapsed = Date.now() - createdAt.getTime();
  const day = 1000 * 60 * 60 * 24;

  if (elapsed < day) {
    return `Today, ${new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(createdAt)}`;
  }
  if (elapsed < day * 2) {
    return `Yesterday, ${new Intl.DateTimeFormat("en", { hour: "numeric", minute: "2-digit" }).format(createdAt)}`;
  }
  return new Intl.DateTimeFormat("en", { month: "short", day: "numeric" }).format(createdAt);
}

function renderLinks() {
  const query = searchInput.value.trim().toLowerCase();
  const visibleLinks = [...links]
    .sort((first, second) => new Date(second.createdAt) - new Date(first.createdAt))
    .filter((link) => `${link.name} ${link.originalUrl} ${link.code}`.toLowerCase().includes(query));

  rowsElement.innerHTML = visibleLinks.map((link) => {
    const safeName = escapeHtml(link.name);
    const safeUrl = escapeHtml(link.originalUrl);
    const safeCode = escapeHtml(link.code);
    const shortUrl = escapeHtml(makeShortUrl(link.code));

    return `<tr>
      <td>
        <div class="link-cell">
          <span class="link-cell-copy"><strong>${safeName}</strong><span title="${safeUrl}">${safeUrl}</span></span>
        </div>
      </td>
      <td><a class="short-url" href="${shortUrl}" title="${shortUrl}">${shortUrl}</a></td>
      <td><span class="click-count" data-code="${safeCode}">${formatNumber(link.clicks)}</span></td>
      <td><span class="created-date">${escapeHtml(formatCreatedAt(link.createdAt))}</span></td>
      <td><button class="row-copy" type="button" data-copy-code="${safeCode}" aria-label="Copy short link for ${safeName}" title="Copy short link"><svg viewBox="0 0 20 20" fill="none" aria-hidden="true"><rect x="7" y="7" width="9" height="10" rx="1.7" stroke="currentColor" stroke-width="1.5"/><path d="M13 7V5.8A1.8 1.8 0 0 0 11.2 4H5.8A1.8 1.8 0 0 0 4 5.8v5.4A1.8 1.8 0 0 0 5.8 13H7" stroke="currentColor" stroke-width="1.5"/></svg></button></td>
    </tr>`;
  }).join("");

  const hasLinks = links.length > 0;
  emptyState.hidden = hasLinks;
  searchTools.hidden = !hasLinks;
  linksTable.hidden = !hasLinks || visibleLinks.length === 0;
  noMatchingLinks.hidden = !hasLinks || visibleLinks.length > 0;
  linkCountElement.textContent = formatNumber(links.length);
  loadMoreWrap.hidden = !nextCursor;
}

function renderAnalytics(payload) {
  const totalClicks = Number(payload.totalClicks);
  const totalLinks = Number(payload.totalLinks);
  analytics.hidden = totalLinks === 0;
  document.querySelector("#total-clicks").textContent = formatNumber(totalClicks);
  document.querySelector("#total-links").textContent = formatNumber(totalLinks);
  document.querySelector("#click-label").textContent = totalClicks === 1 ? "click" : "clicks";
  document.querySelector("#link-label").textContent = totalLinks === 1 ? "link" : "links";

  const bucketCount = 30;
  const bucketSeconds = 2;
  const currentBucket = Math.floor(Date.now() / 1000 / bucketSeconds) * bucketSeconds;
  const values = Array(bucketCount).fill(0);
  for (const item of payload.timeline) {
    const bucket = Math.floor(Number(item.bucketStart) / bucketSeconds) * bucketSeconds;
    const age = Math.floor((currentBucket - bucket) / bucketSeconds);
    const index = bucketCount - 1 - age;
    if (index >= 0 && index < bucketCount) values[index] += Number(item.clicks);
  }

  const plot = { left: 38, right: 630, top: 24, bottom: 153 };
  const maximum = Math.max(1, ...values);
  const points = values.map((value, index) => {
    const x = plot.left + (index / (bucketCount - 1)) * (plot.right - plot.left);
    const y = plot.bottom - (value / maximum) * (plot.bottom - plot.top);
    return { x, y };
  });
  const linePath = points.map((point, index) => `${index === 0 ? "M" : "L"} ${point.x.toFixed(1)} ${point.y.toFixed(1)}`).join(" ");
  const areaPath = `${linePath} L ${plot.right} ${plot.bottom} L ${plot.left} ${plot.bottom} Z`;
  document.querySelector("#click-chart-line").setAttribute("d", linePath);
  document.querySelector("#click-chart-area").setAttribute("d", areaPath);
  document.querySelector("#click-chart-point").setAttribute("cx", points.at(-1).x.toFixed(1));
  document.querySelector("#click-chart-point").setAttribute("cy", points.at(-1).y.toFixed(1));
  document.querySelector("#chart-max-label").textContent = formatNumber(maximum);

  const recentClicks = values.reduce((total, count) => total + count, 0);
  document.querySelector("#recent-clicks").textContent = `${formatNumber(recentClicks)} ${recentClicks === 1 ? "click" : "clicks"}`;
  noClicks.hidden = recentClicks > 0;
}

function renderWorkers(payload) {
  const workers = Array.isArray(payload.workers) ? payload.workers : [];
  workerInstances = Array.isArray(payload.instances) ? payload.instances : [];
  const activeWorkers = workers.filter((worker) => worker.status === "active").length;
  const liveWorkers = workers.filter((worker) => worker.status !== "offline").length;
  const minimumWorkers = workerInstances.reduce((total, instance) => total + instance.minWorkers, 0);
  const maximumWorkers = workerInstances.reduce((total, instance) => total + instance.maxWorkers, 0);
  document.querySelector("#active-worker-count").textContent = formatNumber(activeWorkers);
  document.querySelector("#total-worker-count").textContent = formatNumber(liveWorkers);
  addWorkerButton.disabled = workerInstances.length === 0 || liveWorkers >= maximumWorkers;
  removeWorkerButton.disabled = workerInstances.length === 0 || liveWorkers <= minimumWorkers;
  workerEmpty.hidden = workers.length > 0;
  const maxInFlight = Math.max(1, ...workers.map((worker) => Number(worker.activeRedirects) || 0));
  workerLoadGraph.innerHTML = workers.map((worker) => {
    const workerId = escapeHtml(worker.workerId);
    const status = ["active", "paused", "offline"].includes(worker.status) ? worker.status : "offline";
    const activeRedirects = Number(worker.activeRedirects) || 0;
    const redirectsServed = Number(worker.redirectsServed) || 0;
    const loadWidth = activeRedirects === 0 ? 0 : Math.max(3, (activeRedirects / maxInFlight) * 100);

    return `<div class="worker-load-row" role="listitem">
      <div class="worker-load-meta"><span class="worker-load-name" title="${workerId}">${workerId}</span><span class="worker-load-values">${formatNumber(activeRedirects)} active · ${formatNumber(redirectsServed)} processed</span></div>
      <div class="worker-load-track" role="meter" aria-label="${workerId} active redirects" aria-valuemin="0" aria-valuemax="${maxInFlight}" aria-valuenow="${activeRedirects}"><span class="worker-load-fill" data-status="${status}" style="width:${loadWidth}%"></span></div>
    </div>`;
  }).join("");

  workerRows.innerHTML = workers.map((worker) => {
    const workerId = escapeHtml(worker.workerId);
    const instanceId = escapeHtml(worker.instanceId || "unknown");
    const status = ["active", "paused", "offline"].includes(worker.status) ? worker.status : "offline";
    const isEnabled = status === "active";
    const controlLabel = isEnabled ? "Pause" : "Resume";

    return `<tr>
      <td>${workerId}</td>
      <td title="${instanceId}">${instanceId}</td>
      <td><span class="worker-state" data-status="${status}">${status.charAt(0).toUpperCase()}${status.slice(1)}</span></td>
      <td class="worker-count">${formatNumber(worker.redirectsServed)}</td>
      <td><button class="worker-toggle" type="button" data-worker-id="${workerId}" data-worker-enabled="${isEnabled}" aria-label="${controlLabel} ${workerId}" ${status === "offline" ? "disabled" : ""}>${controlLabel}</button></td>
    </tr>`;
  }).join("");
}

async function refreshAnalytics() {
  if (analyticsRequestInFlight || document.hidden) return;

  analyticsRequestInFlight = true;
  try {
    const query = new URLSearchParams();
    const codes = links.slice(0, 100).map((link) => link.code);
    if (codes.length > 0) query.set("codes", codes.join(","));
    const queryString = query.size > 0 ? `?${query}` : "";
    const [payload, workerPayload] = await Promise.all([
      readResponse(await fetch(`/api/analytics${queryString}`, { cache: "no-store" })),
      readResponse(await fetch("/api/workers", { cache: "no-store" }))
    ]);
    const clickCounts = new Map(payload.linkClicks.map((link) => [link.code, Number(link.clicks)]));

    links = links.map((link) => clickCounts.has(link.code)
      ? { ...link, clicks: clickCounts.get(link.code) }
      : link);
    for (const element of rowsElement.querySelectorAll(".click-count[data-code]")) {
      if (clickCounts.has(element.dataset.code)) {
        element.textContent = formatNumber(clickCounts.get(element.dataset.code));
      }
    }
    renderAnalytics(payload);
    renderWorkers(workerPayload);
  } catch {
    // Keep the last successful snapshot visible if a polling request fails.
  } finally {
    analyticsRequestInFlight = false;
  }
}

function renderDashboard() {
  renderLinks();
}

function showToast(message) {
  toast.textContent = message;
  toast.hidden = false;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toast.hidden = true;
  }, 2400);
}

async function copyText(value, button) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
    } else {
      const temporaryInput = document.createElement("textarea");
      temporaryInput.value = value;
      temporaryInput.setAttribute("readonly", "");
      temporaryInput.style.position = "fixed";
      temporaryInput.style.opacity = "0";
      document.body.append(temporaryInput);
      temporaryInput.select();
      const didCopy = document.execCommand("copy");
      temporaryInput.remove();
      if (!didCopy) throw new Error("Clipboard unavailable");
    }

    button?.setAttribute("aria-label", "Copied");
    showToast("Short link copied to clipboard.");
    window.setTimeout(() => {
      if (button?.isConnected) {
        button.setAttribute("aria-label", "Copy short link");
      }
    }, 1400);
  } catch {
    showToast("Could not access the clipboard. Select and copy the link instead.");
  }
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  destinationInput.setCustomValidity("");

  let destination;
  try {
    destination = new URL(destinationInput.value.trim());
  } catch {
    destinationInput.setCustomValidity("Enter a complete URL, including https://.");
    form.reportValidity();
    return;
  }

  if (!new Set(["http:", "https:"]).has(destination.protocol)) {
    destinationInput.setCustomValidity("Use a URL that starts with http:// or https://.");
    form.reportValidity();
    return;
  }

  const submitButton = form.querySelector("button[type=submit]");
  submitButton.disabled = true;
  try {
    const payload = await readResponse(await fetch("/api/links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: destination.href })
    }));
    if (!payload.link?.code) throw new Error("The server returned an invalid short link.");

    links.unshift(payload.link);
    searchInput.value = "";
    renderDashboard();
    refreshAnalytics();
    generatedLink.href = makeShortUrl(payload.link.code);
    generatedLink.textContent = generatedLink.href;
    copyGeneratedButton.dataset.copyCode = payload.link.code;
    resultPanel.hidden = false;
    destinationInput.value = "";
    showToast("Short link created.");
  } catch (error) {
    showToast(error.message || "Could not create the short link.");
  } finally {
    submitButton.disabled = false;
  }
});

destinationInput.addEventListener("input", () => {
  destinationInput.setCustomValidity("");
});

searchInput.addEventListener("input", renderLinks);
loadMoreButton.addEventListener("click", () => {
  if (nextCursor) loadLinks({ cursor: nextCursor, append: true });
});

document.addEventListener("click", (event) => {
  const copyButton = event.target.closest("[data-copy-code]");
  if (copyButton) {
    const link = links.find((item) => item.code === copyButton.dataset.copyCode);
    if (link) copyText(makeShortUrl(link.code), copyButton);
  }
});

document.addEventListener("click", async (event) => {
  const button = event.target.closest(".worker-toggle");
  if (!button || button.disabled) return;

  const workerId = button.dataset.workerId;
  const enabled = button.dataset.workerEnabled !== "true";
  button.disabled = true;
  try {
    await readResponse(await fetch(`/api/workers/${encodeURIComponent(workerId)}/state`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled })
    }));
    await refreshAnalytics();
    showToast(`${enabled ? "Resumed" : "Paused"} ${workerId}.`);
  } catch (error) {
    showToast(error.message || `Could not change ${workerId} status.`);
  } finally {
    if (button.isConnected) button.disabled = false;
  }
});

async function changeWorkerCount(delta, button) {
  button.disabled = true;
  let failureMessage = "Could not change worker count.";

  try {
    await refreshAnalytics();
    const currentCount = workerInstances.reduce((total, instance) => total + Number(instance.workerCount), 0);
    const expectedCount = currentCount + delta;
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const candidates = workerInstances
        .filter((instance) => delta > 0
          ? instance.workerCount < instance.maxWorkers
          : instance.workerCount > instance.minWorkers)
        .sort((first, second) => delta > 0
          ? first.workerCount - second.workerCount
          : second.workerCount - first.workerCount);
      if (candidates.length === 0) {
        failureMessage = delta > 0 ? "All worker pools are at their maximum." : "All worker pools are at their minimum.";
        break;
      }

      const target = candidates[attempt % candidates.length];
      const response = await fetch("/api/workers/scale", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ delta, instanceId: target.instanceId })
      });
      if (response.status === 409) {
        failureMessage = (await response.json().catch(() => ({}))).error || failureMessage;
        await refreshAnalytics();
        continue;
      }

      const result = await readResponse(response);
      if (!result.applied) {
        await refreshAnalytics();
        continue;
      }

      const poolChanged = await waitForWorkerPoolSize(expectedCount);
      if (!poolChanged) failureMessage = "Worker change started but status has not updated yet.";
      showToast(`${delta > 0 ? "Added" : "Removed"} a worker in ${result.instanceId}.`);
      return;
    }
    showToast(failureMessage);
  } catch (error) {
    showToast(error.message || failureMessage);
  } finally {
    button.disabled = false;
    refreshAnalytics();
  }
}

async function waitForWorkerPoolSize(expectedCount) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, 250));
    await refreshAnalytics();
    const workerCount = workerInstances.reduce((total, instance) => total + Number(instance.workerCount), 0);
    if (workerCount === expectedCount) return true;
  }
  return false;
}

addWorkerButton.addEventListener("click", () => changeWorkerCount(1, addWorkerButton));
removeWorkerButton.addEventListener("click", () => changeWorkerCount(-1, removeWorkerButton));

renderDashboard();
loadLinks();
window.setInterval(refreshAnalytics, 1500);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshAnalytics();
});