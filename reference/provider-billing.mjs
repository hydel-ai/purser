#!/usr/bin/env node
/**
 * Provider-agnostic GPU billing helpers.
 * RunPod implements this; Vast.ai can plug in later without changing Purser core.
 *
 * RunPod facts (verified against docs + GraphQL/REST schema):
 * - Pod.costPerHr / REST cost = compute only (not disk).
 * - Container + volume disk are billed separately ($0.10/GB/month while running).
 * - myself.currentSpendPerHr / spendDetails include storage burn.
 * - REST GET /v2/billing/pods returns per-pod totalAmount (gpu+cpu+disk); needs billing:read.
 * - GraphQL myself.billing.gpuCloud is aggregated by gpuType/time — no podId.
 * - Balance-delta attribution cannot see network volumes or serverless spend.
 */

/** Documented RunPod pod disk rates while running (USD / GB / month). */
export const RUNPOD_DISK_USD_PER_GB_MONTH = Object.freeze({
  containerRunning: 0.10,
  volumeRunning: 0.10
});

/** Average month length used to convert $/GB/month → $/hr (RunPod bills disk per-second). */
export const HOURS_PER_MONTH = 730;

/**
 * @typedef {object} SettlementAttribution
 * @property {"reconciled"|"unreconciled"} status
 * @property {number|null} providerMinor
 * @property {number} meteredMinor
 * @property {number|null} deltaMinor
 * @property {string} reason
 * @property {"billing_api"|"client_balance"|null} source
 */

export function diskStorageHourlyUsd({
  volumeInGb = 0,
  containerDiskInGb = 0,
  rates = RUNPOD_DISK_USD_PER_GB_MONTH,
  hoursPerMonth = HOURS_PER_MONTH
} = {}) {
  const vol = Math.max(0, Number(volumeInGb) || 0);
  const disk = Math.max(0, Number(containerDiskInGb) || 0);
  if (!(hoursPerMonth > 0)) return 0;
  return (vol * rates.volumeRunning + disk * rates.containerRunning) / hoursPerMonth;
}

export function totalHourlyUsd({
  costPerHr = 0,
  volumeInGb = 0,
  containerDiskInGb = 0,
  storageHourlyOverride = null,
  rates = RUNPOD_DISK_USD_PER_GB_MONTH
} = {}) {
  const compute = Number(costPerHr) > 0 ? Number(costPerHr) : 0;
  const storage = storageHourlyOverride != null && Number.isFinite(Number(storageHourlyOverride))
    ? Math.max(0, Number(storageHourlyOverride))
    : diskStorageHourlyUsd({ volumeInGb, containerDiskInGb, rates });
  return compute + storage;
}

export function usdToMinorCeil(usd) {
  return Math.max(0, Math.ceil(Number(usd) * 1_000_000));
}

/**
 * Validate REST /v2/billing/pods records before finalizing.
 * Incomplete coverage → retry; negatives / wrong pod IDs → unreconciled (not clamped).
 */
export function validateBillingRecords({
  records = [],
  podIds = [],
  startedAtMs,
  stoppedAtMs,
  coverageRatio = 0.95
} = {}) {
  const wanted = new Set((podIds || []).filter(Boolean));
  if (!wanted.size) {
    return { ok: false, retry: false, reason: "billing_missing_pod_ids", totalUsd: null };
  }
  if (!Array.isArray(records) || !records.length) {
    return { ok: false, retry: true, reason: "billing_empty", totalUsd: null };
  }

  let totalUsd = 0;
  let timeBilledMs = 0;
  for (const r of records) {
    if (r?.podId == null || r.podId === "") {
      return { ok: false, retry: false, reason: "billing_missing_record_pod_id", totalUsd: null };
    }
    if (!wanted.has(r.podId)) {
      return { ok: false, retry: false, reason: "billing_pod_id_mismatch", totalUsd: null };
    }
    if (typeof r.totalAmount === "number") {
      if (!(r.totalAmount >= 0) || !Number.isFinite(r.totalAmount)) {
        return { ok: false, retry: false, reason: "billing_negative_or_invalid_amount", totalUsd: null };
      }
      totalUsd += r.totalAmount;
    }
    if (typeof r.gpuAmount === "number" && r.gpuAmount < 0) {
      return { ok: false, retry: false, reason: "billing_negative_or_invalid_amount", totalUsd: null };
    }
    if (typeof r.diskAmount === "number" && r.diskAmount < 0) {
      return { ok: false, retry: false, reason: "billing_negative_or_invalid_amount", totalUsd: null };
    }
    if (typeof r.timeBilledMs === "number" && Number.isFinite(r.timeBilledMs)) {
      if (r.timeBilledMs < 0) {
        return { ok: false, retry: false, reason: "billing_negative_or_invalid_amount", totalUsd: null };
      }
      timeBilledMs += r.timeBilledMs;
    }
  }

  const needMs = Math.max(0, (Number(stoppedAtMs) || 0) - (Number(startedAtMs) || 0));
  if (needMs > 0 && timeBilledMs < needMs * coverageRatio) {
    return {
      ok: false,
      retry: true,
      reason: "billing_incomplete_coverage",
      totalUsd: null,
      timeBilledMs,
      needMs
    };
  }

  return { ok: true, retry: false, reason: "billing_api", totalUsd, timeBilledMs };
}

/**
 * Prefer REST pod billing when valid; else clientBalance delta only when no foreign overlap.
 * Network volumes and serverless are invisible to balance attribution — document callers must
 * treat balance deltas as unsafe whenever those could have run.
 */
export function attributeProviderCharge({
  meteredMinor,
  billingTotalUsd = null,
  balanceBeforeUsd = null,
  balanceAfterUsd = null,
  foreignPodsObserved = false,
  billingApiOk = false
} = {}) {
  const metered = Math.max(0, Math.trunc(Number(meteredMinor) || 0));

  if (billingApiOk && typeof billingTotalUsd === "number" && Number.isFinite(billingTotalUsd)) {
    if (billingTotalUsd < 0) {
      return {
        status: "unreconciled",
        providerMinor: null,
        meteredMinor: metered,
        deltaMinor: null,
        reason: "billing_negative_or_invalid_amount",
        source: null
      };
    }
    const providerMinor = usdToMinorCeil(billingTotalUsd);
    return {
      status: "reconciled",
      providerMinor,
      meteredMinor: metered,
      deltaMinor: providerMinor - metered,
      reason: "billing_api",
      source: "billing_api"
    };
  }

  if (
    !foreignPodsObserved
    && typeof balanceBeforeUsd === "number"
    && typeof balanceAfterUsd === "number"
    && Number.isFinite(balanceBeforeUsd)
    && Number.isFinite(balanceAfterUsd)
  ) {
    const deltaUsd = balanceBeforeUsd - balanceAfterUsd;
    if (deltaUsd < -1e-9) {
      return {
        status: "unreconciled",
        providerMinor: null,
        meteredMinor: metered,
        deltaMinor: null,
        reason: "balance_increased",
        source: null
      };
    }
    const providerMinor = usdToMinorCeil(Math.max(0, deltaUsd));
    return {
      status: "reconciled",
      providerMinor,
      meteredMinor: metered,
      deltaMinor: providerMinor - metered,
      reason: "client_balance_delta",
      source: "client_balance"
    };
  }

  return {
    status: "unreconciled",
    providerMinor: null,
    meteredMinor: metered,
    deltaMinor: null,
    reason: foreignPodsObserved ? "foreign_pods_in_window" : "charge_unavailable",
    source: null
  };
}

/**
 * True-up over hold/budget tolerance → unreconciled rather than posting a huge adjustment.
 * Default maxDeltaRatio=2 means a positive delta may be at most 2× max(granted, metered);
 * larger swings are treated as attribution failure (fail closed). Override via
 * PURSER_RUNPOD_TRUEUP_MAX_RATIO / trueUpMaxDeltaRatio, or an absolute maxDeltaMinor.
 */
export function isImplausibleTrueUp({
  deltaMinor,
  meteredMinor,
  grantedMinor,
  maxDeltaRatio = 2,
  maxDeltaMinor = null
} = {}) {
  const delta = Number(deltaMinor) || 0;
  if (delta <= 0) return { implausible: false };
  if (maxDeltaMinor != null && delta > maxDeltaMinor) {
    return { implausible: true, reason: "true_up_exceeds_absolute_cap" };
  }
  const cap = Math.max(Number(grantedMinor) || 0, Number(meteredMinor) || 0);
  if (cap > 0 && delta > cap * maxDeltaRatio) {
    return { implausible: true, reason: "true_up_exceeds_hold_tolerance" };
  }
  return { implausible: false };
}

export function createGpuBillingAdapter(impl) {
  if (!impl?.id || typeof impl.estimateTotalHourlyUsd !== "function") {
    throw new Error("GpuBillingAdapter requires id and estimateTotalHourlyUsd");
  }
  return {
    id: impl.id,
    estimateStorageHourlyUsd: impl.estimateStorageHourlyUsd
      || ((args) => diskStorageHourlyUsd(args)),
    estimateTotalHourlyUsd: impl.estimateTotalHourlyUsd,
    compareLiveRates: impl.compareLiveRates || ((myself, meteredHourly) => {
      const providerHourly = typeof myself?.currentSpendPerHr === "number"
        ? myself.currentSpendPerHr : null;
      return { providerHourly, meteredHourly, diverge: false, ratio: null };
    }),
    fetchPodCharges: impl.fetchPodCharges || (async () => ({ ok: false, totalUsd: null, error: "not_implemented" })),
    attributeCharge: impl.attributeCharge || attributeProviderCharge,
    validateBillingRecords: impl.validateBillingRecords || validateBillingRecords
  };
}

/**
 * RunPod adapter: disk from documented rates + Pod.volumeInGb/containerDiskInGb;
 * live cross-check via myself.currentSpendPerHr / spendDetails;
 * settlement via REST /v2/billing/pods (preferred; needs billing:read) or attributable clientBalance delta.
 */
export function createRunpodBillingAdapter({
  restBaseUrl = "https://api.runpod.io/v2",
  fetchImpl = globalThis.fetch,
  rates = RUNPOD_DISK_USD_PER_GB_MONTH,
  divergeAbsUsd = 0.02,
  divergePct = 0.05,
  timeoutMs = 10_000
} = {}) {
  const base = String(restBaseUrl || "").replace(/\/$/, "");

  return createGpuBillingAdapter({
    id: "runpod",

    estimateStorageHourlyUsd(args = {}) {
      return diskStorageHourlyUsd({ ...args, rates });
    },

    estimateTotalHourlyUsd({
      costPerHr = 0,
      volumeInGb = 0,
      containerDiskInGb = 0,
      storageHourlyOverride = null
    } = {}) {
      return totalHourlyUsd({
        costPerHr, volumeInGb, containerDiskInGb, storageHourlyOverride, rates
      });
    },

    compareLiveRates(myself, meteredHourly, {
      absUsd = divergeAbsUsd, pct = divergePct
    } = {}) {
      let providerHourly = null;
      if (typeof myself?.currentSpendPerHr === "number") {
        providerHourly = myself.currentSpendPerHr;
      } else if (myself?.spendDetails && typeof myself.spendDetails === "object") {
        const d = myself.spendDetails;
        const parts = [d.gpuComputePerHour, d.localStoragePerHour, d.networkStoragePerHour]
          .map((n) => (typeof n === "number" ? n : 0));
        if (parts.some((n) => n > 0)) providerHourly = parts.reduce((a, b) => a + b, 0);
      }
      const metered = Number(meteredHourly) || 0;
      if (providerHourly == null || !(metered >= 0)) {
        return { providerHourly, meteredHourly: metered, diverge: false, ratio: null };
      }
      const delta = Math.abs(providerHourly - metered);
      const ratio = metered > 0 ? delta / metered : (providerHourly > 0 ? 1 : 0);
      const diverge = delta >= absUsd && ratio >= pct;
      return { providerHourly, meteredHourly: metered, diverge, ratio, delta };
    },

    async fetchPodCharges({
      apiKey, podIds = [], startTime, endTime, bucketSize = "hour",
      signal, timeoutMs: callTimeoutMs
    } = {}) {
      if (!apiKey || !base) return { ok: false, totalUsd: null, error: "missing_key_or_base" };
      const ids = [...new Set((podIds || []).filter(Boolean))];
      if (!ids.length) return { ok: true, totalUsd: 0, records: [] };

      const ms = callTimeoutMs ?? timeoutMs;
      let totalUsd = 0;
      const records = [];
      for (const podId of ids) {
        const url = new URL(`${base}/billing/pods`);
        url.searchParams.set("podId", podId);
        url.searchParams.set("bucketSize", bucketSize);
        if (startTime) url.searchParams.set("startTime", new Date(startTime).toISOString());
        if (endTime) url.searchParams.set("endTime", new Date(endTime).toISOString());

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), ms);
        const onParentAbort = () => ctrl.abort();
        if (signal) {
          if (signal.aborted) ctrl.abort();
          else signal.addEventListener("abort", onParentAbort, { once: true });
        }
        let res;
        try {
          res = await fetchImpl(url, {
            method: "GET",
            headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
            signal: ctrl.signal
          });
          // Abort covers the body read as well.
          const body = await res.json();
          if (!(res.status >= 200 && res.status < 300)) {
            return { ok: false, totalUsd: null, error: `http_${res.status}` };
          }
          const rows = Array.isArray(body?.records) ? body.records : [];
          records.push(...rows);
          if (body?.metadata?.totals && typeof body.metadata.totals.totalAmount === "number") {
            totalUsd += body.metadata.totals.totalAmount;
          } else {
            for (const r of rows) {
              if (typeof r.totalAmount === "number") totalUsd += r.totalAmount;
            }
          }
        } catch (err) {
          const timedOut = err?.name === "AbortError" || ctrl.signal.aborted;
          return {
            ok: false,
            totalUsd: null,
            error: timedOut ? "upstream_timeout" : (err?.message || "network_error"),
            timedOut
          };
        } finally {
          clearTimeout(timer);
          if (signal) signal.removeEventListener("abort", onParentAbort);
        }
      }
      return { ok: true, totalUsd, records };
    },

    attributeCharge: attributeProviderCharge,
    validateBillingRecords
  });
}
