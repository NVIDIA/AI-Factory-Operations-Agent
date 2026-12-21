// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import {
  contextSkipsApproval,
  requestIdentityApproval,
  sessionAccessExtension,
} from "../automation-context.ts";
import { runMutationOnce } from "../mutation-ledger.ts";
import {
  formatKubectlApproval,
  isKubectlExecFallback,
  resolveCluster,
  validateKubectlAdminRequest,
  validateKubectlReadRequest,
  type KubectlRequest,
  type KubernetesClusterConfig,
} from "./policy.ts";
import { runKubectl, toolResult } from "./runner.ts";
import { projectRead, summarize } from "./views.ts";

type KubernetesConfig = {
  command?: string;
  defaultCluster?: string;
  clusters?: Record<string, string | KubernetesClusterConfig>;
  maxOutputBytes?: number;
  timeoutMs?: number;
  editEnabled?: boolean;
  hitl?: boolean;
  approvalTimeoutMs?: number;
};

function config(value: unknown): Required<KubernetesConfig> {
  const raw = value && typeof value === "object" ? (value as KubernetesConfig) : {};
  return {
    command: raw.command || "/tools/kubectl",
    defaultCluster: raw.defaultCluster || "local",
    clusters: raw.clusters || {},
    maxOutputBytes: raw.maxOutputBytes || 1_048_576,
    timeoutMs: raw.timeoutMs || 60_000,
    editEnabled: raw.editEnabled === true,
    hitl: raw.hitl !== false,
    approvalTimeoutMs: raw.approvalTimeoutMs || 120_000,
  };
}


function rejectedResult(error: unknown) {
  const reason = error instanceof Error ? error.message : "kubectl request was rejected";
  return toolResult({
    command: ["kubectl", "<rejected>"],
    blocked: true,
    executed: false,
    reason,
    exitCode: null,
    stdout: "",
    stderr: reason,
  });
}

async function executeRequest(
  settings: Required<KubernetesConfig>,
  toolCallId: string,
  toolName: string,
  rawParams: Record<string, unknown>,
  request: KubectlRequest,
) {
  const cluster = resolveCluster(rawParams.cluster, settings.defaultCluster, settings.clusters);
  const projection = toolName === "run_kubectl" && !request.mutating
    ? projectRead(request.args, rawParams.view, rawParams.pageToken)
    : undefined;
  const execute = () => runKubectl(
    settings.command,
    projection?.args ?? request.args,
    cluster.kubeconfig,
    settings.timeoutMs,
    settings.maxOutputBytes,
    request.stdin,
    cluster.server,
    cluster.tlsServerName,
  );
  const attempt = request.mutating
    ? await runMutationOnce({
        toolCallId,
        toolName,
        target: `${cluster.name}:${request.targets.join(",")}`,
        args: { args: request.args, stdinSha256: request.stdinSha256 },
      }, execute, value => value.code === 0 ? "completed" : "failed")
    : { replayed: false as const, state: "completed" as const, result: await execute() };
  if (attempt.replayed) return toolResult({
    cluster: cluster.name,
    command: ["kubectl", ...request.args],
    mutating: true,
    replayed: true,
    executed: false,
    idempotencyKey: toolCallId,
    previousStatus: attempt.state,
  });
  const execution = attempt.result;
  if (projection && execution.code === 0) {
    const page = summarize(projection.view, execution.stdout, [cluster.name, ...request.args], projection.token);
    return toolResult({
      cluster: cluster.name, command: ["kubectl", ...projection.args], mutating: false,
      exitCode: execution.code, stderr: execution.stderr, ...page,
    });
  }
  return toolResult({
    cluster: cluster.name,
    command: ["kubectl", ...request.args],
    mutating: request.mutating,
    idempotencyKey: request.mutating ? toolCallId : undefined,
    targets: request.targets,
    stdinSha256: request.stdinSha256,
    exitCode: execution.code,
    stdout: execution.stdout,
    stderr: execution.stderr,
  });
}

export default definePluginEntry({
  id: "kubernetes",
  name: "Kubernetes",
  description: "Approval-aware kubectl access to registered Kubernetes clusters.",
  register(api) {
    const settings = config(api.pluginConfig);
    api.session.state.registerSessionExtension(sessionAccessExtension);

    api.registerTrustedToolPolicy({
      id: "kubernetes-access",
      description: "Validates Kubernetes tools and requires approval for Edit mutations.",
      async evaluate(event, context) {
        if (isKubectlExecFallback(event.toolName, event.params)) {
          return {
            block: true,
            blockReason: "Kubernetes commands are available only through run_kubectl or run_kubectl_admin. Do not retry with exec.",
          };
        }
        try {
          if (event.toolName === "run_kubectl") {
            const read = validateKubectlReadRequest(event.params.args);
            projectRead(read.args, event.params.view, event.params.pageToken);
            return;
          }
          if (event.toolName !== "run_kubectl_admin") return;
          const request = validateKubectlAdminRequest(event.params.args, event.params.stdin);
          if (!settings.hitl || contextSkipsApproval(context)) return;
          const cluster = resolveCluster(event.params.cluster, settings.defaultCluster, settings.clusters);
          const approval = formatKubectlApproval(request, cluster.name);
          const identityDecision = await requestIdentityApproval(context, {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            ...approval,
            severity: "warning",
            timeoutMs: settings.approvalTimeoutMs,
          });
          if (identityDecision === "allow") return;
          if (identityDecision) return {
            block: true,
            blockReason: identityDecision === "timeout" ? "Approval timed out." : "Action denied by user.",
          };
          return {
            requireApproval: {
              ...approval,
              severity: "warning",
              timeoutMs: settings.approvalTimeoutMs,
              timeoutBehavior: "deny",
            },
          };
        } catch (error) {
          return {
            block: true,
            blockReason: error instanceof Error ? error.message : "kubectl request was rejected",
          };
        }
      },
    });

    api.registerTool({
      name: "run_kubectl",
      label: "Kubernetes Agent",
      description:
        "Run one read-only kubectl operation against a registered cluster. For replica counts use view=shortfalls with args [\"get\",\"deployments\",\"-A\"]. For live pod failures use view=blockers with [\"get\",\"pods\",\"-A\"], optionally add --field-selector spec.nodeName=NODE. Follow nextPageToken until null. Pass argv without the kubectl prefix. The Kubernetes credential enforces read-only access. Mutations use run_kubectl_admin when edit mode is enabled. Interactive access, Secrets, credential overrides, and shell syntax are rejected.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["args"],
        properties: {
          cluster: {
            type: "string",
            description: "Registered cluster name. Defaults to " + settings.defaultCluster + ".",
          },
          view: {
            type: "string", enum: ["shortfalls", "blockers"],
            description: "Counts and up to 20 matching rows. Use get deployments for shortfalls or get pods for blockers, optionally -A or -n NS. Omit output flags.",
          },
          pageToken: {
            type: "string",
            description: "Repeat the same view and args with the prior nextPageToken. Restart if the projection changed.",
          },
          args: {
            type: "array",
            minItems: 1,
            maxItems: 64,
            items: { type: "string" },
            description: "kubectl arguments beginning with a supported read command.",
          },
        },
      },
      async execute(toolCallId: string, rawParams: Record<string, unknown>) {
        try {
          return await executeRequest(
            settings,
            toolCallId,
            "run_kubectl",
            rawParams,
            validateKubectlReadRequest(rawParams.args),
          );
        } catch (error) {
          return rejectedResult(error);
        }
      },
    });

    if (settings.editEnabled) api.registerTool({
      name: "run_kubectl_admin",
      label: "Kubernetes Admin",
      description:
        "Run exact kubectl arguments, including noninteractive exec inside existing pods for diagnostics or authorized changes. Pod exec uses this tool even when the child command only reads data; run_kubectl cannot execute commands in pods. Execution has the container’s existing device mounts and privileges. Edit mode requires approval and Auto mode does not. For scripts, use exec with -i before -- and send the script through stdin to bash -s. Without -i, kubectl does not forward stdin into the container. Use run_kubectl for resource reads.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["args"],
        properties: {
          cluster: {
            type: "string",
            description: "Registered cluster name. Defaults to " + settings.defaultCluster + ".",
          },
          args: {
            type: "array",
            minItems: 1,
            maxItems: 64,
            items: { type: "string" },
            description: "Exact kubectl arguments as a JSON array, without the kubectl prefix; never a JSON-encoded string.",
          },
          stdin: {
            type: "string",
            maxLength: 1048576,
            description: "Optional exact standard input for kubectl. For exec, include -i before -- to forward it. Supply real newline characters for multiline scripts, not literal backslash-n sequences.",
          },
        },
      },
      async execute(toolCallId: string, rawParams: Record<string, unknown>) {
        try {
          return await executeRequest(
            settings,
            toolCallId,
            "run_kubectl_admin",
            rawParams,
            validateKubectlAdminRequest(rawParams.args, rawParams.stdin),
          );
        } catch (error) {
          return rejectedResult(error);
        }
      },
    });
  },
});
