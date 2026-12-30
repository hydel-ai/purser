# Contributing to Agent Money Framework

AMF is an open v0.1 specification, schema set, and conformance suite. Contributions that tighten the protocol, catch edge cases, or add rail adapters are welcome.

## Ways to help

1. **Report real friction.** Open an issue describing a concrete incident or gap: what rail was used, what the agent spent, which control failed or didn't exist, and a public link if one exists.
2. **Propose spec changes.** Open a PR against `SPEC.md` and the matching files in `schemas/` and `examples/`. Explain what failure mode the change fixes and whether it affects `Core`, `+Approvals`, or `+Treasury`.
3. **Add conformance tests.** If you found an ambiguity in `SPEC.md`, add a test case to `conformance/run.mjs` so implementations agree on the behavior.
4. **Test against your gateway or wallet.** Run `npm run test:conformance -- <your-authorizer-url>` and tell us what didn't fit.

## Rules of thumb

- Keep `SPEC.md` normative (RFC 2119 / RFC 8174) and keep informative notes clearly labeled.
- Every change to a schema must pass `npm run validate-schemas`.
- Every change to `reference/` or `conformance/` must pass `npm run test:all`.
- Do not add unsourced numbers, claims, or links to `SIGNALS.md`.
- By submitting a contribution, you agree to license it under Apache-2.0 (see `LICENSE`).
