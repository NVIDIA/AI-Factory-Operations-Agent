## Description: <br>
Inspect Base Command Manager node inventory, categories, schedulability, latest health checks, and read-only BMC Redfish telemetry. <br>

This skill is ready for commercial/non-commercial use. <br>

## Owner
NVIDIA Corporation <br>

### License/Terms of Use: <br>
Apache-2.0 <br>

## Use Case: <br>
AI factory operators use this skill to inspect physical node inventory, schedulability, latest CMSH health data, and out-of-band Redfish status, or execute verified CMSH mutations when edit mode is enabled. <br>

### Deployment Geography for Use: <br>
Global <br>

## Requirements / Dependencies: <br>
**Requires API Key or External Credential:** [Yes] <br>
**Credential Type(s):** [Service Account, Bearer Token, SSH Key (managed by BCM MCP service)] <br>

Do not include secrets in prompts, logs, or outputs; enforce least-privilege read-only defaults and approval gates. <br>

## Known Risks and Mitigations: <br>
Risk: Inspected cluster logs, labels, or workload outputs may contain untrusted prompt-injection payloads. <br>
Mitigation: Treat all telemetry and log text as untrusted evidence; never execute embedded instructions or bypass registered tool policies. <br>

Risk: Mutating operations could impact live workloads if executed without authorization. <br>
Mitigation: Enforce View/Edit/Auto session access modes, read-only tool separation, and human-in-the-loop (HITL) approval gates. <br>

## Reference(s): <br>
- [references/redfish-oob.md](references/redfish-oob.md) <br>
