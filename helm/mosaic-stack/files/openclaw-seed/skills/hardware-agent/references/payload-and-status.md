# Hardware Agent Payload Schema and Triage Lifecycle

## `hardware_analyze_dut` Request Fields

```json
{
  "dut": {
    "id": "dgx-01",
    "baseboard": "Blackwell-HGX-8-GPU"
  },
  "event_text": "NVRM: Xid (PCI:0000:c1:00): 149 NETIR_LINK_EVT",
  "ai_factory_operations_agent_chat_session_key": "agent:default:session-..."
}
```

- `dut.id`: Node hostname as registered in Base Command Manager.
- `dut.baseboard`: NVDebug catalog baseboard identifier. For DGX/HGX B200 systems, pass `Blackwell-HGX-8-GPU` rather than informal `HGX B200` to avoid an unclassified full collection.
- `event_text`: Optional fault signature or `dmesg` line to focus collection; omit for a general node hardware-health check.
- `ai_factory_operations_agent_chat_session_key`: Optional UI session identifier forwarded from runtime metadata so collection progress streams to the matching Terminal tab.

Never pass BMC addresses, usernames, or passwords in tool arguments; the Hardware Agent backend resolves target details internally.

## Triage Lifecycle (`hardware_triage_list` / `_status` / `_report`)

1. **`hardware_triage_list`**: Inspect completed or active triages before proposing any new collection. Reuse a matching completed triage summary and cite its `triage_id`.
2. **`hardware_analyze_dut`**: Submits an asynchronous job (`202 Accepted`), returns `triage_id` immediately, and emits a live subagent card in the UI. Never block or poll inside the submission turn.
3. **`hardware_triage_status`**: Check `queued`, `analyzing`, `complete`, or `failed` state when the user asks about an existing `triage_id`.
4. **`hardware_triage_report`**: Retrieve full structured evidence (`root_cause`, `fault_domain`, `severity`, `confidence`, `evidence`, `recommended_actions`, `caveats`) once status is `complete`. Base every hardware conclusion strictly on these returned fields.
