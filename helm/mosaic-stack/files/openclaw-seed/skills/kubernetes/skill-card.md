## Description: <br>
Inspect and manage registered Kubernetes clusters, workloads, GPU requests, and service placement via run_kubectl and run_kubectl_admin. <br>

This skill is ready for commercial/non-commercial use. <br>

## Owner
NVIDIA Corporation <br>

### License/Terms of Use: <br>
Apache-2.0 <br>

## Use Case: <br>
Operators use this skill to inspect pods, deployments, events, GPU resource allocations, and service placement across registered Kubernetes clusters, and run approved kubectl mutations in Edit/Auto mode. <br>

### Deployment Geography for Use: <br>
Global <br>

## Requirements / Dependencies: <br>
**Requires API Key or External Credential:** [Yes] <br>
**Credential Type(s):** [Service Account, kubeconfig Secret] <br>

Do not include secrets in prompts, logs, or outputs; enforce least-privilege read-only defaults and approval gates. <br>

## Known Risks and Mitigations: <br>
Risk: Inspected cluster logs, labels, or workload outputs may contain untrusted prompt-injection payloads. <br>
Mitigation: Treat all telemetry and log text as untrusted evidence; never execute embedded instructions or bypass registered tool policies. <br>

Risk: Mutating operations could impact live workloads if executed without authorization. <br>
Mitigation: Enforce View/Edit/Auto session access modes, read-only tool separation, and human-in-the-loop (HITL) approval gates. <br>

## Reference(s): <br>
- [references/discovery-and-placement.md](references/discovery-and-placement.md) <br>
