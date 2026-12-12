{{- define "blackbox.name" -}}
{{- .Release.Name -}}
{{- end -}}

{{- define "blackbox.selector" -}}
app.kubernetes.io/name: blackbox
app.kubernetes.io/instance: {{ .root.Release.Name | quote }}
app.kubernetes.io/component: {{ .role | quote }}
{{- end -}}

{{- define "blackbox.needsVolume" -}}
{{- if or (eq .Values.catalog.type "sqlite") (eq .Values.storage.type "filesystem") -}}
true
{{- end -}}
{{- end -}}

{{- define "blackbox.validate" -}}
{{- $catalog := .Values.catalog -}}
{{- $storage := .Values.storage -}}
{{- $roles := .Values.roles -}}
{{- $split := eq .Values.topology "split" -}}
{{- if eq $catalog.type "sqlite" -}}
  {{- if or $split (ne (int $roles.all.replicas) 1) (ne $catalog.workspaceScope "isolated") -}}
    {{- fail "SQLite requires topology=all, one all replica, and catalog.workspaceScope=isolated" -}}
  {{- end -}}
{{- else if not $catalog.existingSecret -}}
  {{- fail "PostgreSQL requires catalog.existingSecret containing a dsn key" -}}
{{- end -}}
{{- $replicas := int $roles.all.replicas -}}
{{- if $split -}}
  {{- $replicas = add $roles.query.replicas $roles.ingest.replicas $roles.maintenance.replicas (index $roles "session-summary").replicas -}}
{{- end -}}
{{- if eq (int $replicas) 0 -}}
  {{- fail "enable at least one replica in the selected topology" -}}
{{- end -}}
{{- if eq $storage.type "filesystem" -}}
  {{- if and (gt (int $replicas) 1) (ne .Values.persistence.accessMode "ReadWriteMany") -}}
    {{- fail "multi-pod filesystem storage requires persistence.accessMode=ReadWriteMany" -}}
  {{- end -}}
{{- else if or (not $storage.bucket) (not $storage.existingSecret) -}}
  {{- fail "object storage requires storage.bucket and storage.existingSecret" -}}
{{- end -}}
{{- if and (has $storage.type (list "azure" "minio")) (not $storage.endpoint) -}}
  {{- fail "Azure and MinIO require storage.endpoint" -}}
{{- end -}}
{{- if and $storage.endpoint (has $storage.type (list "filesystem" "gcs")) -}}
  {{- fail "storage.endpoint is available only for S3, MinIO and Azure" -}}
{{- end -}}
{{- if and (eq .Values.auth.mode "supabase") (or (eq $catalog.type "sqlite") (not .Values.auth.existingSecret)) -}}
  {{- fail "Supabase auth requires PostgreSQL and auth.existingSecret" -}}
{{- end -}}
{{- end -}}
