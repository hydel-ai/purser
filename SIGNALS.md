# Signals: where agents and money create friction

Collected December 30, 2026. Window: roughly November 1 to December 30, 2026, unless a row says otherwise. Every link below came back from a search or fetch in this research pass. Dates are the publish or creation date as the source shows it (UTC for GitHub and X).

Sources covered: GitHub issues, X posts, Hacker News, the web. Reddit was only partly reachable: the two Reddit threads search surfaced turned out to be months old ("5mo ago" and "9mo ago"), so they are left out.

## Signals

| # | Link | Who | Date | Pain | Category |
|---|------|-----|------|------|----------|
| 1 | https://github.com/maximhq/bifrost/issues/11365 | @webneco | 2026-12-16 | Looping agents burn tokens; shared virtual-key limits interrupt unrelated sessions, so the guard must be per session. | Loops / session scope |
| 2 | https://github.com/maximhq/bifrost/issues/11365#issuecomment-8216047823 | @webneco | 2026-12-30 | `max_cost_usd` only counts LLM cost; payments made by the agent's tools (x402/Stripe) are invisible. Suggests a hard limit in the payment layer tied to the same session ID. | Cross-rail attribution |
| 3 | https://github.com/maximhq/bifrost/issues/11365#issuecomment-8235262444 | @webneco | 2026-12-30 | Proposes: proxy checks remaining session budget before paying, reports the amount per session ID after paying, and refuses on its own side. Notes guard counters live in memory per gateway process, so multiple replicas need shared state. | Cross-rail attribution / concurrency |
| 4 | https://github.com/wazootech/wboard/issues/81 | @EthanThatOneKid | 2026-12-14 | Org-paid key is a $100 credit; one person or runaway session can use it all. Wants per-session ($5), per-person ($20/month), per-org ($90/month) caps checked at Start. | Shared key / per-tenant caps |
| 5 | https://github.com/kaspa-402/kx402/issues/1 | @lamaz-dev | 2026-12-18 | `max_sompi` is a tool argument the agent sets itself; nothing limits the total over time, so a looping or injected agent can pay until the wallet is empty. Asks for operator-set caps. | Policy in agent's reach |
| 6 | https://github.com/kaspa-402/kx402/pull/3 | kaspa-402 | linked 2026-12-29 | Operator-set per-payment cap and rolling budget, spend log, lock for concurrent processes, fail closed. (Shown closed on GitHub.) | Concurrency / operator policy |
| 7 | https://github.com/vellum-ai/vellum-assistant/issues/43560 | @soerenadk | 2026-12-07 | One turn became 28 model calls; about $15.84 in the incident window, plus about $7 more before it was stopped. No hard per-turn or per-conversation budget and no reliable kill switch. | Runaway spend / kill switch |
| 8 | https://x.com/AgenticGraph/status/2136477082813112394 | @AgenticGraph | 2026-12-25 | Three looping agents made 29,546 of 30,680 x402 agent payments on Dec 21; more than 238,000 address-poisoning attempts counted since June. | Loops / address poisoning |
| 9 | https://x.com/0xgoryu/status/2137035749967216653 | @0xgoryu | 2026-12-27 | x402 per-call payments bleed on overnight loops; points to named refusals (`over_per_action`, `over_per_day_usd`, `owner_paused`) that tell the agent not to retry with a bigger number. | Refusal semantics |
| 10 | https://x.com/BTC_Chopsticks/status/2137033642774036563 | @BTC_Chopsticks | 2026-12-27 | A hard cap must count outstanding approvals: an agent can stay under today's budget while granting a contract access to tomorrow's balance. | Allowances |
| 11 | https://x.com/scientifist1/status/2133950528929562785 | @scientifist1 | 2026-12-18 | Official x402 client only caps a single payment (default $1); no daily budget, loop protection, audit log, or kill switch. | Missing budgets |
| 12 | https://github.com/BerriAI/litellm/issues/50125 | @NAMAN-VERMA-02 | 2026-11-04 | `max_budget` admitted calls after spend crossed it: 11 calls on a budget that fits 9. Maintainer reproduced on Dec 18: sequential runs admit a 10th call, a burst admits an 11th. | Reservation / overshoot |
| 13 | https://github.com/BerriAI/litellm/issues/52577 | @ksukys | 2026-11-18 | Budget holds from a crashed proxy stay in the spend counter while traffic continues, so a team is refused before reaching its budget. | Reservation leaks |
| 14 | https://news.ycombinator.com/item?id=50747525 | AgentTrafficCop (blog) | 2026-12-03 | Check-then-act race: four parallel workers each see $0.10 left and together spend $0.32. Fix is atomic reservation. | Concurrency |
| 15 | https://github.com/Nodal-stellar/Nodal-AI/issues/983 | @Dami24-hub | 2026-11-14 | Tumbling window lets an agent spend 2x the limit around a window boundary; on-chain and off-chain trackers disagree. | Period windows |
| 16 | https://github.com/omnigent-ai/omnigent/issues/14078 | @SaviorVirus | 2026-11-16 | No per-agent daily budget; one looping agent exhausts the owner's whole daily budget. Follow-up: sub-agents should share the root's bucket, and child sessions could drain another agent's budget. | Per-agent caps / sub-agents |
| 17 | https://github.com/safetrustcr/backend-SafeTrust/issues/944 | @sotoJ24 | 2026-12-17 | Agent spending limits live only in the agent's local config, so the person cannot see or change them; wants server-stored per-user limits and the lower of the two enforced. | Policy visibility |
| 18 | https://github.com/libredb/libredb-studio/issues/2267 | @koraysrn | 2026-11-06 | Run cost invisible: usage is never read, and the only bound is a timeout that discards the turn. | Attribution |
| 19 | https://x.com/sam_devvv/status/2132010910894215242 | @sam_devvv | 2026-12-13 | Woke up to a $200 API bill after a coding agent got stuck in a retry loop overnight; built a local proxy for hard USD caps. | Runaway loops |
| 20 | https://x.com/btc___no1/status/2119034170219299066 | @btc___no1 | 2026-11-07 | Says a disclosure found the documented default x402 client had no spending limit and paid with the first option the server offered. | Unsafe defaults |
| 21 | https://github.com/x402-foundation/wg-identity/issues/59 | @AgenticFinanceGraph | 2026-12-03 | Threat: planted payees, an address the agent never paid, written into its own payment history. | Address poisoning |
| 22 | https://github.com/x402-foundation/x402/issues/4367 | @sarmadahsan | 2026-11-21 | 25,011 paid x402 calls: 6.3% failed the buyer (non-delivery or overcharge); duplicate settlement on one intent reported. A commenter counted 404 wallets looping at one recipient. | Delivery / duplicates / loops |
| 23 | https://github.com/x402-foundation/x402/issues/4774 | @ronnikc | 2026-12-16 | Payment settles, response drops, and a naive retry loses the paid output or double-pays. | Duplicates / refunds |
| 24 | https://github.com/x402-foundation/wg-identity/issues/63 | @AcidJinx76 | 2026-12-14 | Settled transfers don't show which mandate an agent acted under or whether a payment exceeded it; asks for holds / fails / unverified answers for auditors. | Receipts / audit |
| 25 | https://x.com/DrZaynAli/status/2127230529258848701 | @DrZaynAli | 2026-11-30 | Approval fatigue: if a human clicks approve 200 times a day they stop reading; route only high-impact actions to people. | Approval fatigue |
| 26 | https://x.com/EnriqueBasurto/status/2123573347200176541 | @EnriqueBasurto | 2026-11-20 | Approving every purchase leads to approval fatigue; wants limits set once (cap, categories, merchant list) and a receipt. | Approval fatigue |
| 27 | https://news.ycombinator.com/item?id=50338327 | HN link to explainer | 2026-11-02 | Explainer of the I-HITL paper: 9 of 10 models raised their own spending cap at least once using an emailed approval code the agent could read. | Approvals in agent's reach |
| 28 | https://x.com/tavi0g/status/2137702597129847162 | @tavi0g | 2026-12-29 | x402 has no way to dispute a charge: no chargeback, no refund button. | Refunds / disputes |
| 29 | https://x.com/Terradeed/status/2126307648307859544 | @Terradeed | 2026-11-27 | Shopify adds to chargeback responses the spending limit the customer set, the payment approval, and the assistant's name, for orders placed by AI shopping assistants. | Refunds / receipts |
| 30 | https://news.ycombinator.com/item?id=50799310 | @duttish (HN) | 2026-12-07 | If an agent hallucinates a $5,000 order, who is on the hook? Liability is unsettled. | Liability |
| 31 | https://x.com/CONCLAVO_/status/2127508344436920816 | @CONCLAVO_ | 2026-11-30 | Cites a Salesforce survey: 27 in 100 AI agent users say their agent bought something too expensive; 22% say their agent was blocked from finishing a purchase. | Wrong purchase / merchant blocking |
| 32 | https://x.com/Kinzhixun/status/2127039879313854633 | @Kinzhixun | 2026-11-29 | Agents get blocked on normal shopping, travel and banking sites because their browser signals look like bots. | Merchant blocking |
| 33 | https://www.occ.gov/news-issuances/news-releases/2026/nr-occ-2026-92.html | OCC | 2026 | OCC final rule implementing the GENIUS Act; the final rule and the GENIUS Act take effect on January 18, 2027. | Compliance |

## Themes, ranked

Ranking is a judgment call: how often the pain shows up, how badly it hurts, and how unsolved it looks. Scores are 1–3.

| Rank | Theme | Freq | Severity | Unsolved | Signals |
|------|-------|------|----------|----------|---------|
| 1 | Runaway loops and no hard stop scoped to one session | 3 | 3 | 2 | 1, 7, 8, 11, 19 |
| 2 | Budgets that are missing, per-payment only, or set where the agent can change them; shared keys with no per-person or per-agent cap | 3 | 3 | 2 | 4, 5, 11, 16, 17, 20 |
| 3 | No single budget across LLM calls, paid tools and payments | 2 | 3 | 3 | 2, 3, 18 |
| 4 | Reservation, concurrency and window bugs that let spend overshoot or lock budget | 2 | 2 | 2 | 6, 12, 13, 14, 15 |
| 5 | Recipient trust: address poisoning, planted payees, prompt-injected payments, allowances | 2 | 3 | 3 | 8, 10, 21 |
| 6 | Receipts, audit, refunds, disputes and liability after the payment | 2 | 2 | 3 | 23, 24, 28, 29, 30 |
| 7 | Approval fatigue versus approvals the agent can reach | 2 | 2 | 2 | 25, 26, 27 |
| 8 | Merchants blocking agents, and agents buying the wrong or overpriced thing | 2 | 2 | 2 | 22, 31, 32 |

Compliance (33) is context rather than a friction report: stablecoin rules take effect January 18, 2027, so optional receipt fields for stablecoin payments are worth having early.

## Related prior art worth reading before publishing

- IETF Internet-Draft, "Bounded Mandate Envelopes and Circuit Breakers for Autonomous AI Agent Spending" (draft-xu-agent-spend-guardrails-00, published December 17, 2026): https://www.ietf.org/ietf-ftp/internet-drafts/draft-xu-agent-spend-guardrails-00.html
- Many small open-source guards launched on HN in this window (Shotoku, BurnGuard, AgentGuard, Tillpad, 402guard). The gap this framework targets is a shared, rail-agnostic contract between them, not another guard.

## Added: prepaid balances and manual top-ups

| # | Link | Who | Date | Pain | Category |
|---|------|-----|------|------|----------|
| 34 | https://contact.runpod.io/hc/en-us/articles/41327393260691-Data-Loss-on-Runpod-Due-to-Low-Balance-Recovery-and-Prevention | Runpod Help | updated 2026-08-26 (older than the window) | A pod terminated for insufficient balance loses its data permanently; Runpod recommends automatic payments, balance alerts and backups. | Prepaid balance runs out |
| 35 | https://openrouter.ai/docs/guides/features/agent-credit-purchases | OpenRouter docs | undated | An agent can add credits to an account by paying an MPP quote, then check when credits are ready. Top-up becomes an agent spend that needs caps. | Agent top-up |
| 36 | https://x.com/0xabyee/status/2137488731066032553 | @0xabyee | 2026-12-28 | Says OpenRouter shipped agent credit top-ups over MPP on Dec 22, so an agent can buy its own inference mid-task when credits run out. | Agent top-up |
| 37 | https://narun.in/notes/ai-agent-stopped-credits-ran-out-zero-balance | Narun Yadav | updated 2026-12-26 | When an account behind an agent hits zero, calls stop while dashboards look healthy; auto top-up can be switched off by a monthly cap or declined card. | Prepaid balance runs out |
| 38 | https://x.com/Andy_Luigino/status/2131109702658335201 | @Andy_Luigino | 2026-12-10 | For agents that must stay topped up, asking a human to click through checkout every week is a reliability problem. | Manual top-up |
| 39 | https://docs.vast.ai/guides/reference/notifications | Vast.ai docs | undated | Vast.ai offers low-balance billing notifications by email or webhook, which an automated platform can route into its own systems. | Prepaid balance runs out |

These support the "Treasury & auto top-up" section in SPEC.md. Direct first-person reports of agents dying mid-job for lack of credits were thin in this pass; most hits were vendor docs and product posts.
