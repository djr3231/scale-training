{{- define "st.labels" -}}
app.kubernetes.io/part-of: scale-training
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{- define "st.selector" -}}
app.kubernetes.io/name: {{ . }}
{{- end }}

{{- define "st.secretName" -}}
{{- if .Values.secrets.existingSecret }}{{ .Values.secrets.existingSecret }}{{ else }}{{ .Release.Name }}-secrets{{ end }}
{{- end }}
