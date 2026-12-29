import { initVercelAiTelemetry } from '@softprobe/vercel-ai-sdk';

export function startTelemetry() {
  const ingestionKey = process.env.INGESTION_KEY;
  if (!ingestionKey) return undefined;
  return initVercelAiTelemetry({
    ingestionKey,
    otlp: { tracesEndpoint: 'https://explorer.softprobe.ai/api/thelake/v1/traces', protocol: 'http/protobuf' },
    serviceName: 'Uwright',
    environment: 'production',
  });
}
