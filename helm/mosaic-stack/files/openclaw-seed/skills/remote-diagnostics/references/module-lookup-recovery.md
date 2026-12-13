# Recovering Remote Command Lookups on Module-Managed Hosts

A remote `command not found` failure leaves the host environment unresolved and **does not** prove the software is uninstalled.

## Recovery Sequence (Edit or Auto Mode)

Complete these steps on the same configured host before switching integrations or reporting the software as unavailable:

1. **Discover remote environment modules**:
   - Call `run_remote_ssh` with explicit login-shell argv on the target host, starting with `["bash", "-lc", "module avail"]` (or the host's documented module setup script).
   - Never use local sandbox `exec` or another integration's tool list to guess remote host modules.
2. **Load and invoke in a single shell**:
   - If a relevant module appears, load that exact discovered module and run the dependent command in the **same** remote shell invocation (for example `["bash", "-lc", "module load <discovered-module> && command -v <tool> && <tool> <args>"]`).
   - Verify with `module list` and `command -v` when needed. Never guess module names, versions, or binary names.
   - Repeat the discovered `module load` in every subsequent `run_remote_ssh` call that depends on it, because each SSH call starts a fresh environment.
3. **Classify the retry outcome**:
   - Distinguish a command that now executes (even if it returns an application-level error) from a command that remains missing after environment initialization.
   - Report software as unavailable only after remote discovery confirms no applicable module or path exists.

## View Mode and Policy Denials

- In View mode, arbitrary `bash -lc` shells are blocked by the read-only diagnostic argv allowlist. Do not attempt to bypass the allowlist; state that login-shell module discovery requires Edit/Auto or pre-configured host PATHs, and continue with other available read-only integrations.
- Do not hand the operator manual recovery commands that the agent is already authorized to run itself in Edit or Auto mode.
