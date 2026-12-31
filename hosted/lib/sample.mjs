export function sampleOverview() {
  return {
    operator: null,
    budget: {
      session_id: "sess_sample",
      asset: "USD",
      scale: 6,
      budget_state: "normal",
      scopes: {
        session: {
          limit_minor: 20_000_000,
          committed_minor: 1_045_000,
          held_minor: 2_090_000,
          remaining_minor: 16_865_000
        }
      },
      sample: true
    },
    holds: [{
      hold_id: "hold_sample",
      session_id: "sess_sample",
      agent_id: "benten",
      rail: "gpu",
      granted_minor: 2_090_000,
      status: "held",
      sample: true
    }],
    pods: [{
      pod_id: "pod_sample",
      hold_id: "hold_sample",
      session_id: "sess_sample",
      agent_id: "benten",
      cost_per_hr: 2.09,
      granted_minor: 2_090_000,
      checkpointed_minor: 1_045_000,
      budget_state: "normal",
      hard_stopped: false,
      gpu_type_id: "NVIDIA A100 80GB PCIe",
      sample: true
    }],
    signals: [{
      signal_id: "sig_sample",
      pod_id: "pod_sample",
      session_id: "sess_sample",
      kind: "warn",
      budget_state: "warn",
      runway_seconds: 540,
      created_at_ms: Date.now() - 60_000,
      payload: { message: "About 10 minutes of runway left; prepare to checkpoint." }
    }],
    receipts: [{
      receipt_id: "rcpt_sample_000001",
      decision: "checkpoint_committed",
      rail: "gpu",
      amount_minor: 1_045_000,
      session_id: "sess_sample",
      sample: true
    }],
    alerts: [],
    sample_data: true
  };
}
