{{- /* SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
SPDX-License-Identifier: Apache-2.0 */ -}}

{{- define "mosaic-stack.fileAnalysisLimits" -}}
{{- $limits := . -}}
{{- $prefix := "modules.ui.fileAnalysis.limits" -}}
{{- if not (kindIs "map" $limits) }}{{ fail (printf "%s must be a map" $prefix) }}{{ end -}}
{{- $ranges := dict
    "maxFiles" (list 1 32)
    "maxUploadMiB" (list 1 8192)
    "maxExpandedMiB" (list 1 32768)
    "maxArchiveMiB" (list 1 32768)
    "maxSelectedMiB" (list 1 32768)
    "maxReportMiB" (list 1 1024)
    "parserTimeoutSeconds" (list 1 7200)
    "jobTimeoutSeconds" (list 1 86400)
    "retentionSeconds" (list 1 604800)
    "maxJobs" (list 1 128)
    "queueMiB" (list 64 1048576)
    "workMiB" (list 1 262144)
    "reserveMiB" (list 16 262144)
-}}
{{- range $key, $_ := $limits }}
  {{- if not (hasKey $ranges $key) }}{{ fail (printf "%s.%s is unknown" $prefix $key) }}{{ end }}
{{- end }}
{{- range $key, $bounds := $ranges }}
  {{- $n := index $limits $key }}
  {{- $min := first $bounds }}
  {{- $max := last $bounds }}
  {{- if or (not (regexMatch "^[1-9][0-9]{0,6}$" (toJson $n))) (lt (int $n) $min) (gt (int $n) $max) }}
    {{- fail (printf "%s.%s must be an integer in [%d, %d]" $prefix $key $min $max) }}
  {{- end }}
{{- end }}
{{- if gt (int $limits.parserTimeoutSeconds) (int $limits.jobTimeoutSeconds) }}
  {{- fail (printf "%s.parserTimeoutSeconds cannot exceed jobTimeoutSeconds" $prefix) }}
{{- end }}
{{- if le (int $limits.retentionSeconds) (int $limits.jobTimeoutSeconds) }}
  {{- fail (printf "%s.retentionSeconds must exceed jobTimeoutSeconds" $prefix) }}
{{- end }}
{{- $needed := add $limits.maxUploadMiB $limits.workMiB $limits.reserveMiB }}
{{- if gt $needed (int64 $limits.queueMiB) }}
  {{- fail (printf "%s.queueMiB must be at least %d MiB (maxUploadMiB + workMiB + reserveMiB)" $prefix $needed) }}
{{- end }}
{{- /* An NVOS upload may coexist with the raw member and its normalized copy. */}}
{{- $archive := add $limits.maxArchiveMiB (mul 2 $limits.maxSelectedMiB) }}
{{- $work := add (max $limits.maxUploadMiB $limits.maxExpandedMiB $archive) (mul 2 $limits.maxReportMiB) }}
{{- if gt $work (int64 $limits.workMiB) }}
  {{- fail (printf "%s.workMiB must be at least %d MiB for staging and report copies" $prefix $work) }}
{{- end }}
{{- $limits | mustToJson -}}
{{- end -}}
