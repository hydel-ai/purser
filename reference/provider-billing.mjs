#!/usr/bin/env node
/**
 * Provider-agnostic GPU billing helpers.
 * RunPod implements this; Vast.ai can plug in later without changing Purser core.
 *
 * RunPod facts (verified against docs + GraphQL/REST schema):
 * - Pod.costPerHr / REST cost = compute only (not disk).
 * - Container + volume disk are billed separately ($0.10/GB/month while running).
 * - myself.currentSpendPerHr / spendDetails include storage burn.
 * - REST GET /v2/billing/pods returns per-pod totalAmount (gpu+cpu+disk).
 * - GraphQL myself.billing.gpuCloud is aggregated by gpuType/time — no podId.
 */

/** Documented RunPod pod disk rates (USD / GB / month). Network volumes are separate. */
export const RUNPOD_DISK_USD_PER_GB_MONTH = Object.freeze({
  containerRunning: 0.10,
  volumeRunning: 0.10,
  volumeStopped: 0.20
});

/** Average month length used to convert $/GB/month → $/hr (RunPod bills disk per-second). */
export const HOURS_PER_MONTH = 730;

/**
 * @typedef {object} SettlementAttribution
 * @property {"reconciled"|"unreconciled"} status
 * @property {number|null} providerMinor  Provider charge in micro-USD (null if unknown)
 * @property {number} meteredMinor
 * @property {number|null} deltaMinor     provider - metered (null if unreconciled)
 * @property {string} reason
 * @property {"billing_api"|"client_balance"|null} source
 */

/**
 * Tiny adapter surface so another GPU provider (e.g. Vast.ai) can plug in.
 * @typedef {object} GpuBillingAdapter
 * @property {string} id
 * @property {(args: object) => number} estimateStorageHourlyUsd
 * @property {(args: object) => number} estimateTotalHourlyUsd
 * @property {(myself: object, trackedHourly: number) => { providerHourly: number|null, meteredHourly: number, diverge: boolean, ratio: number|null }} compareLiveRates
 * @property {(args: object) => Promise<{ ok: boolean, totalUsd: number|null, records?: object[], error?: string }>} fetchPodCharges
 * @property {(args: object) => SettlementAttribution} attributeCharge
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
 * Prefer REST pod billing when available; else clientBalance delta only when
 * no untracked/foreign pods could have consumed balance in the window.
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
      return {
        providerHourly,
        meteredHourly,
        diverge: false,
        ratio: null
      };
    }),
    fetchPodCharges: impl.fetchPodCharges || (async () => ({ ok: false, totalUsd: null, error: "not_implemented" })),
    attributeCharge: impl.attributeCharge || attributeProviderCharge
  };
}

/**
 * RunPod adapter: disk from documented rates + Pod.volumeInGb/containerDiskInGb;
 * live cross-check via myself.currentSpendPerHr / spendDetails;
 * settlement via REST /v2/billing/pods (preferred) or attributable clientBalance delta.
 */
export function createRunpodBillingAdapter({
  restBaseUrl = "https://api.runpod.io/v2",
  fetchImpl = globalThis.fetch,
  rates = RUNPOD_DISK_USD_PER_GB_MONTH,
  divergeAbsUsd = 0.02,
  divergePct = 0.05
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
      apiKey, podIds = [], startTime, endTime, bucketSize = "hour"
    } = {}) {
      if (!apiKey || !base) return { ok: false, totalUsd: null, error: "missing_key_or_base" };
      const ids = [...new Set((podIds || []).filter(Boolean))];
      if (!ids.length) return { ok: true, totalUsd: 0, records: [] };

      let totalUsd = 0;
      const records = [];
      for (const podId of ids) {
        const url = new URL(`${base}/billing/pods`);
        url.searchParams.set("podId", podId);
        url.searchParams.set("bucketSize", bucketSize);
        if (startTime) url.searchParams.set("startTime", new Date(startTime).toISOString());
        if (endTime) url.searchParams.set("endTime", new Date(endTime).toISOString());
        let res;
        try {
          res = await fetchImpl(url, {
            method: "GET",
            headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }
          });
        } catch (err) {
          return { ok: false, totalUsd: null, error: err?.message || "network_error" };
        }
        if (!(res.status >= 200 && res.status < 300)) {
          return { ok: false, totalUsd: null, error: `http_${res.status}` };
        }
        let body;
        try {
          body = await res.json();
        } catch {
          return { ok: false, totalUsd: null, error: "invalid_json" };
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
      }
      return { ok: true, totalUsd, records };
    },

    attributeCharge: attributeProviderCharge
  });
}
