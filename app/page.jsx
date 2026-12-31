import DemoPanel from "./demo-panel";

export const dynamic = "force-dynamic";

export default function HomePage() {
  return (
    <main className="wrap">
      <header className="hero">
        <p className="eyebrow">Open source</p>
        <h1 className="brand">Purser</h1>
        <p className="tagline">Hold money before an AI agent spends it. Meter while it runs. Warn, then stop.</p>
        <p className="problem">
          Agents call paid APIs and spin up GPUs with no built-in budget. One runaway loop can burn the card.
          Purser sits in front of the spend: authorize a hold, meter commits, then soft_stop and hard_stop when
          the runway runs out.
        </p>
      </header>

      <DemoPanel />

      <section className="get-started" id="get-started">
        <h2>Get started</h2>
        <ol className="steps">
          <li>
            <strong>Run it</strong>
            <pre className="code">{`npx @hydel-ai/purser
# or
docker build -t purser . && docker run --rm -p 8790:8790 purser`}</pre>
            <p className="muted">SQLite by default. Dashboard at http://127.0.0.1:8790/</p>
          </li>
          <li>
            <strong>Point your agent at it</strong>
            <p className="muted">OpenAI SDK — set base URL + session header:</p>
            <pre className="code">{`# Python
from openai import OpenAI
client = OpenAI(
    base_url="http://127.0.0.1:8790/openai/v1",
    api_key="sk-…",  # your key — pass-through
    default_headers={"X-Agent-Session": "sess_demo"},
)

# JavaScript
import OpenAI from "openai";
const client = new OpenAI({
  baseURL: "http://127.0.0.1:8790/openai/v1",
  apiKey: process.env.OPENAI_API_KEY,
  defaultHeaders: { "X-Agent-Session": "sess_demo" },
});`}</pre>
            <p className="muted">RunPod GraphQL:</p>
            <pre className="code">{`GQL_URL = "http://127.0.0.1:8790/runpod/graphql"
# headers: Authorization (your RunPod key) + X-Agent-Session`}</pre>
          </li>
          <li>
            <strong>Set a budget</strong>
            <p className="muted">
              Default is <span className="mono">$20 / session</span> in{" "}
              <span className="mono">examples/policy-benten.json</span> (
              <span className="mono">per_session_minor</span>). Edit and restart — or pass a policy file later.
            </p>
          </li>
        </ol>
        <p className="repo-link">
          <a href="https://github.com/hydel-ai/purser">github.com/hydel-ai/purser</a>
        </p>
      </section>
    </main>
  );
}
