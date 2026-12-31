# Contributing to Purser

## Ways to help

1. **Report real friction** — what rail, what the agent spent, which control failed.
2. **Propose spec changes** — PR against `SPEC.md` + matching `schemas/` / `examples/`; say what failure it fixes.
3. **Add conformance or RunPod mock tests** when you find an ambiguity.
4. Run `npm run test:all` (and `test:postgres` / `test:crash` for storage changes).

## Rules

- Keep `SPEC.md` normative (RFC 2119 / 8174); label informative notes.
- Schema changes must pass `npm run validate-schemas`.
- Prefer the core loop (authorize → meter/commit → warn → stop) over new profiles; put speculative work on `ROADMAP.md`.
- Contributions are Apache-2.0 (see `LICENSE`).
