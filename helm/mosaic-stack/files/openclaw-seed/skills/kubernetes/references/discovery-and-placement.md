# Fleet Scope, Service Placement, and Reachability Verification

## Fleet Scope vs Single Cluster

- A Kubernetes cluster contains only its registered nodes. The physical fleet can also include other Kubernetes clusters, scheduler-managed nodes, bare-metal services, and management hosts.
- An empty GPU inventory in one Kubernetes context says nothing about GPUs elsewhere in the fleet.
- For broader inventory, correlate hostnames and addresses across configured Base Command Manager inventory tools, additional registered Kubernetes clusters, Slurm inventory, or monitoring targets, and state each source's coverage. If no broader inventory is available, report that boundary without concluding the hosts do not exist. Inventory discovery never authorizes access to newly found hosts.

## Capability Verification

- Establish capabilities strictly from this session's registered tools and configured targets before offering an operation.
- Actions advertised by a remote API describe the target's capabilities, not this agent's executable capabilities. Pods, labels, or services belonging to another deployment do not establish that this agent has that integration, credentials, or access.

## Service and Inference Backend Placement

- Distinguish the agent runtime, reverse proxies, and backend services.
- Inspect the deployment's non-secret configuration (`Deployment`, `Service`, `Endpoints`, `ConfigMap`) and follow upstream endpoint URLs before identifying where an inference server or specialist service runs.
- An agent pod's node or GPU allocation does not establish the inference server's placement or GPU count; confirm those from the backend workload or host evidence. Never read `Secret` objects or dump credential-bearing configuration.

## Network Reachability Evidence

- Configuration, endpoint addresses, shared IP prefixes, and `Running` pod phase do not prove end-to-end network reachability or HTTP success.
- Use relevant pod logs, Prometheus metrics, `Endpoints` readiness, or an approved read-only diagnostic tool to verify actual request health.
- When blocked, name the specific tool or target limitation; do not claim View mode prohibits all network diagnostics when read-only checks remain available.
