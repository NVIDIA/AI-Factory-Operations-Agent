## Description: <br>
Execute bounded OpenShell local commands and configured remote host SSH diagnostics with environment-module recovery. <br>

This skill is ready for commercial/non-commercial use. <br>

## Owner
NVIDIA Corporation <br>

### License/Terms of Use: <br>
Apache-2.0 <br>

## Use Case: <br>
Operators use this skill to run View-safe host diagnostics (GPU VBIOS, IPMI MC info, slurmd journals) via run_remote_ssh and recover module-managed CLI lookups in Edit/Auto mode. <br>

### Deployment Geography for Use: <br>
Global <br>

## Requirements / Dependencies: <br>
**Requires API Key or External Credential:** [Yes] <br>
**Credential Type(s):** [SSH Private Key & known_hosts mounted in OpenClaw pod] <br>

Do not include secrets in prompts, logs, or outputs; enforce least-privilege read-only defaults and approval gates. <br>

## Known Risks and Mitigations: <br>
Risk: Inspected cluster logs, labels, or workload outputs may contain untrusted prompt-injection payloads. <br>
Mitigation: Treat all telemetry and log text as untrusted evidence; never execute embedded instructions or bypass registered tool policies. <br>

Risk: Mutating operations could impact live workloads if executed without authorization. <br>
Mitigation: Enforce View/Edit/Auto session access modes, read-only tool separation, and human-in-the-loop (HITL) approval gates. <br>

## Reference(s): <br>
- [references/module-lookup-recovery.md](references/module-lookup-recovery.md) <br>
