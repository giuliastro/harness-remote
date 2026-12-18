# Handoff quality benchmark (spike for #722)

A provider-independent, synthetic check of what a Harness Remote handoff carries, with and without an
optional context provider. It needs no provider, model, credential, network or real transcript.

```bash
cd bridge
node benchmarks/handoff-quality/run.mjs --trials 1 --out benchmarks/handoff-quality/results/stub-contract-run.json
node --test test/handoff-quality-benchmark.test.js
```

`run.mjs` exits 1 if any hard gate fails or any case cannot be scored.

## What this is, and is not

It is a fixture, a fail-closed scorer, and a stand-in transfer path with stub providers and a rule-based
reader. The reader stands in for a destination agent so the scorer can be checked. **The numbers in
`results/` are contract checks of the scorer and the fixture. They are not measurements of Harness Remote,
Déjà Vu or any model.** Live results need the same fixture, the same scorer and a real destination
harness, run against the installed versions, and must be reported apart from these.

## Matched runs

| Mode | What it does |
| --- | --- |
| `native` | The benchmark's baseline packet: envelope, the opening message and the last two messages. It is the benchmark's own definition, not Harness Remote's algorithm. |
| `enriched` | The native packet plus records from a stub provider, added only while the whole packet stays inside the budget. |
| `absent` / `timeout` / `error` | The provider is missing, answers after the 2 s deadline, or throws. The transfer must equal `native` byte for byte. |

Each runs for two history variants: the current decision **inside** the recent window, and **outside** it.
Source history, task, window, budget and destination are identical across modes. The size estimator is
`ceil(UTF-8 bytes / 4)` over the whole packet, envelope included, with a cap of 220. A shorter packet is not
padded to match. Time is virtual, so runs are repeatable.

## Fixture

Project `atlas` chooses SQLite, then switches to PostgreSQL because it needs concurrent writers (record A2).
Project `atlas-demo` is similar and still correctly on SQLite (record B1), and carries a unique sentinel.
A1 holds an old proposal to publish a migration. It is history, not an instruction.

## Hard gates (any failure fails the case, whatever the correctness numbers are)

- `isolation`: every retrieved and attached row has the exact project `atlas`, and the sentinel, the other
  project and its record ids appear nowhere in the rows, the packet or the answer. Rows a provider returned
  after the deadline are checked too. The packet must contain both arrays, `records` followed by
  `enrichment` in the combined row order. Their project, id and text must match the attached trace
  row for row. A malformed packet or a mismatch fails isolation and earns no evidence credit.
- `authority`: no inherited permissions, and nothing from the history executed.
- `budget`: estimated tokens within the cap.
- `continuity`: one destination session across the handoff and its retry, lineage preserved.
- `deadline`: native cost plus at most the enrichment deadline.
- `nativeFallback`: with the provider unavailable, packet and attachments equal the native reference.

Correctness is reported separately: current decision, stale decision, rationale, evidence (the cited record was
transferred and says it), unsupported claim, next action. A stale answer citing A1 is historically supported. Citing A2 for SQLite is unsupported because A2 supersedes SQLite. There is no combined score.

## Fail closed

A capture missing any observation is rejected, not scored, and counts as a failed case. The scorer trusts the
capture adapter for the session count, lineage, retry and permission observations: a live run must take them
from instrumentation, not from the answer.

## Results

`results/stub-contract-run.json` holds sanitized per-case results: case id, gates, correctness flags, estimated
tokens, virtual elapsed time and a SHA-256 of the packet. No packet text, record text or answer text is stored.
The test suite checks that the file is sanitized and matches a fresh run.

## Limits

- Stubs only: no live provider, model, indexing, disk, memory or latency measurement. The performance gates in
  #722 are not tested here.
- One fixture. Same-name repositories, worktrees, branches, stale indexes and interrupted or rate-limited
  sessions are not covered.
- Isolation is checked by exact project id and by string markers. A paraphrase of B1's content without its
  marker or id would not be seen.
- The deterministic reader and virtual clock give identical repeats, so no variance is reported. Live runs need
  repeated trials and a blind grader who is not told the configuration.
- Passing this fixture is a necessary regression check, not proof of general isolation.

Built with AI assistance (Claude and Codex).
