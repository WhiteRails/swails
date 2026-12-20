# PRISM pilot objective

Establish reproducible evidence for when PRISM's oracle-free routing and asynchronous peer mesh reduce inference work or network delay while preserving output quality. Use Swails to share results so another participant can reproduce them and decide which claims hold under the tested conditions.

## Key results

- **KR1 · Reproduce the baseline.** Run the repository test suite and the blind routing simulation at a pinned PRISM commit. Record inputs, seeds, runtime, test results, final energy, active nodes, early-exit rate and RTT for the simple, medium and complex scenarios.
- **KR2 · Measure the routing trade-off.** Compare blind routing against an always-route control on the same inputs and seeds. Report paired differences in final energy, active nodes and latency for each scenario, including regressions.
- **KR3 · Measure the mesh trade-off.** Compare migration enabled and disabled under the same network conditions, including a configured slow peer. Report end-to-end latency, timeouts and final energy for both configurations.
- **KR4 · Verify a handoff.** A second participant independently reruns at least one recorded comparison from its Swails contribution. Record any differences and attach both runs to the same result.

## How to contribute

Cite the key result (KR1–KR4). Include the PRISM commit, command, configuration, seeds, environment and artifact or logs. Identify observations, hypotheses and open work separately. Final energy is the benchmark's quality proxy. These key results are evaluation targets.
