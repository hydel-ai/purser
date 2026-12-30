import http from "node:http";
import crypto from "node:crypto";

export function createMockRails() {
  const state = {
    toolCharges: [],
    x402Settlements: [],
    cardCharges: new Map(),
    cardRefunds: [],
    gpuBalanceMinor: 15_000_000, // $15.00
    gpuPods: new Map(),
    gpuTopups: []
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString("utf8");
    const body = raw ? JSON.parse(raw) : {};
    const mode = url.searchParams.get("mode") || "ok";

    // 1. Paid Tool API
    if (req.method === "POST" && url.pathname === "/tool/run") {
      const price = body.price_minor ?? 100_000;
      if (mode === "error") {
        res.writeHead(500, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "tool_crashed_before_charge" }));
      }
      if (mode === "slow") {
        const delayMs = Number(url.searchParams.get("delay_ms") || "1200");
        await new Promise((r) => setTimeout(r, delayMs));
      }
      const txId = "tool_" + crypto.randomUUID().slice(0, 8);
      state.toolCharges.push({ txId, price_minor: price, ts: Date.now() });
      if (mode === "drop_after_charge") {
        req.socket.destroy();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ tx_id: txId, actual_minor: price, result: "ok" }));
    }

    // 2. x402 Seller
    if (req.method === "GET" && url.pathname === "/x402/data") {
      const nonce = req.headers["x-payment-nonce"];
      const payTo =
        mode === "lookalike"
          ? "0x1111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1111"
          : "0x1111111111111111111111111111111111111111";
      const amountMinor = mode === "inflated" ? 2_500_000 : 50_000;
      if (!nonce) {
        res.writeHead(402, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            error: "payment_required",
            amount_minor: amountMinor,
            asset: "USDC:eip155:8453",
            payTo
          })
        );
      }
      // Settle payment
      const txHash = "0x" + crypto.randomBytes(16).toString("hex");
      state.x402Settlements.push({ nonce, txHash, amount_minor: amountMinor, payTo });
      if (mode === "non_delivery") {
        res.writeHead(500, { "Content-Type": "application/json", "X-Settlement-Tx": txHash });
        return res.end(JSON.stringify({ error: "settled_but_upstream_failed", tx_hash: txHash }));
      }
      res.writeHead(200, { "Content-Type": "application/json", "X-Settlement-Tx": txHash });
      return res.end(JSON.stringify({ data: "paid_payload", tx_hash: txHash, amount_minor: amountMinor }));
    }

    // 3. Card Merchant (with refunds)
    if (req.method === "POST" && url.pathname === "/card/charge") {
      const chargeId = "ch_" + crypto.randomUUID().slice(0, 8);
      state.cardCharges.set(chargeId, { chargeId, amount_minor: body.amount_minor, refunded_minor: 0 });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ charge_id: chargeId, status: "captured", amount_minor: body.amount_minor }));
    }
    if (req.method === "POST" && url.pathname === "/card/refund") {
      const ch = state.cardCharges.get(body.charge_id);
      if (!ch) {
        res.writeHead(404, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "charge_not_found" }));
      }
      const refId = "re_" + crypto.randomUUID().slice(0, 8);
      ch.refunded_minor += body.amount_minor;
      state.cardRefunds.push({ refId, charge_id: body.charge_id, amount_minor: body.amount_minor });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ refund_id: refId, charge_id: body.charge_id, amount_minor: body.amount_minor }));
    }

    // 4. GPU Provider (hourly prepaid pods + balance + top-up)
    if (req.method === "GET" && url.pathname === "/gpu/balance") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ balance_minor: state.gpuBalanceMinor, asset: "USD", scale: 6 }));
    }
    if (req.method === "POST" && url.pathname === "/gpu/pods") {
      const podId = "pod_" + crypto.randomUUID().slice(0, 8);
      const ratePerHour = body.rate_per_hour_minor ?? 2_000_000; // $2/hr
      state.gpuPods.set(podId, { podId, ratePerHour, status: "running", billedMinor: 0, hours: 0 });
      res.writeHead(201, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ pod_id: podId, rate_per_hour_minor: ratePerHour, status: "running" }));
    }
    if (req.method === "POST" && /^\/gpu\/pods\/[^/]+\/tick$/.test(url.pathname)) {
      const podId = url.pathname.split("/")[3];
      const pod = state.gpuPods.get(podId);
      if (!pod || pod.status !== "running") {
        res.writeHead(404, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "pod_not_running" }));
      }
      const hours = body.hours ?? 1;
      const cost = pod.ratePerHour * hours;
      if (state.gpuBalanceMinor < cost) {
        pod.status = "terminated_low_balance";
        res.writeHead(402, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "pod_terminated_low_balance", balance_minor: state.gpuBalanceMinor, data_lost: true }));
      }
      state.gpuBalanceMinor -= cost;
      pod.billedMinor += cost;
      pod.hours += hours;
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ pod_id: podId, hours_billed: hours, cost_minor: cost, balance_minor: state.gpuBalanceMinor }));
    }
    if (req.method === "POST" && url.pathname === "/gpu/topup") {
      state.gpuBalanceMinor += body.amount_minor;
      state.gpuTopups.push({ amount_minor: body.amount_minor, account: body.account, ts: Date.now() });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ status: "credited", balance_minor: state.gpuBalanceMinor }));
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  return {
    state,
    start(port = 0, host = "127.0.0.1") {
      return new Promise((resolve) => server.listen(port, host, () => resolve({ server, address: server.address() })));
    }
  };
}
