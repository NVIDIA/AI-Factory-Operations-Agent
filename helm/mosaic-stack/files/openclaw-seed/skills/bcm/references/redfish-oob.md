# Out-of-Band BMC Inspection via Redfish (`bcm_redfish_*`)

## Capability Discovery

- Determine Redfish availability from the `bcm_redfish_*` tools registered in the current session (`bcm_search_tools` only searches `bcm_execute_tool` diagnostic commands and does not list agent tools).
- Prefer `bcm_redfish_*` over CMSH when a node is unreachable in-band or powered down, or for power state, hardware health, thermal/fan sensors, PSU draw, System Event Log (SEL), and firmware inventory.
- Pass only the Base Command Manager `hostname`; the service resolves the BMC IP and credentials internally. Never prompt the user for BMC credentials or output them.

## Read-Only Enforcement & Advertised `Actions`

- Redfish access is strictly **read-only in every session mode** (View, Edit, and Auto). Resets, power cycling, BMC configuration, accounts, sessions, certificates, event subscriptions, and virtual media are unavailable.
- If a user requests a Redfish write/power action, state that Redfish mutations are unavailable through this agent rather than retrying through another tool.
- An `Actions` object inside a Redfish JSON payload is descriptive BMC metadata, **not** an executable agent capability — never offer to run advertised Redfish actions or ask for confirmation to execute them.

## Tool Selection & Multi-Chassis Handling

1. **Use named tools first**:
   - `bcm_redfish_system_summary` — power state, overall health, model, BIOS version (`hostname: "dgx-03"`).
   - `bcm_redfish_thermal` — temperatures closest to thresholds and fan speeds.
   - `bcm_redfish_power` — power draw and PSU status.
   - `bcm_redfish_sel` — newest BMC SEL entries (`hostname: "dgx-03", limit: 20`; report timestamp, severity, source, and message). If `complete: false`, report failed sources from `errors` (missing entries from a failed source are unknown, not empty).
   - `bcm_redfish_firmware` — firmware inventory.
2. **Multi-chassis systems (e.g., DGX GPU baseboards)**:
   - Pass `chassis` to `bcm_redfish_thermal` or `bcm_redfish_power` when the default chassis does not cover the target baseboard.
3. **Allowlisted raw GET fallback**:
   - Use `bcm_redfish_get` with an allowlisted `/redfish/v1/...` path (starting from collections such as `/redfish/v1/Chassis`) only when named tools omit required detail. A refusal means the path is outside the read-only allowlist.
