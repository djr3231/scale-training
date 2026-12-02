/**
 * OpenTelemetry bootstrap. Loaded BEFORE the app with `node -r @scale/common/dist/tracing.js`,
 * so that http, pg, ioredis, kafkajs and pino are patched before anything imports them.
 *
 * Enabled only when OTEL_EXPORTER_OTLP_ENDPOINT is set. Standard OTEL_* env vars work, e.g.
 *   OTEL_SERVICE_NAME=orders
 *   OTEL_TRACES_SAMPLER=parentbased_traceidratio  OTEL_TRACES_SAMPLER_ARG=0.1   (keep 10% of traces)
 */
import { NodeSDK } from '@opentelemetry/sdk-node';
import { getNodeAutoInstrumentations } from '@opentelemetry/auto-instrumentations-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';

if (process.env.OTEL_EXPORTER_OTLP_ENDPOINT && process.env.OTEL_SDK_DISABLED !== 'true') {
  const sdk = new NodeSDK({
    traceExporter: new OTLPTraceExporter(),
    instrumentations: [
      getNodeAutoInstrumentations({
        // Very noisy and not useful for this app.
        '@opentelemetry/instrumentation-fs': { enabled: false },
        '@opentelemetry/instrumentation-dns': { enabled: false },
        '@opentelemetry/instrumentation-net': { enabled: false },
        '@opentelemetry/instrumentation-http': {
          ignoreIncomingRequestHook: (req) => /^\/(health|metrics)/.test(req.url ?? ''),
        },
      }),
    ],
  });
  sdk.start();
  (globalThis as { __otelSdk?: NodeSDK }).__otelSdk = sdk;
}
