import "dotenv/config";
import * as Sentry from "@sentry/node";

let initialized = false;

export interface TelemetryConfig {
  enabled: boolean;
  environment: string;
  release: string;
  dsnHost: string | null;
}

export function initSentry(): TelemetryConfig {
  const dsn = process.env.SENTRY_DSN?.trim();
  const environment = process.env.SENTRY_ENVIRONMENT?.trim() || "development";
  const release = process.env.SENTRY_RELEASE?.trim() || "flowguard-copilot@2.0.0";

  if (!dsn || dsn.includes("<key>")) {
    return { enabled: false, environment, release, dsnHost: null };
  }

  let dsnHost: string | null = null;
  try {
    const parsed = new URL(dsn);
    const projectId = parsed.pathname.replace(/\/+$/, "").split("/").pop() ?? "";
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      !parsed.username ||
      !parsed.hostname ||
      !/^\d+$/.test(projectId)
    ) {
      return { enabled: false, environment, release, dsnHost: null };
    }
    dsnHost = parsed.host;
  } catch {
    return { enabled: false, environment, release, dsnHost: null };
  }

  if (!initialized) {
    // @sentry/node v11+:
    // - Do NOT use deprecated @sentry/tracing
    // - Do NOT set removed flags like streamGenAiSpans or enableTruncation
    // - gen_ai spans stream cleanly as standalone envelope items in v10.61+/v11+
    Sentry.init({
      dsn,
      environment,
      release,
      tracesSampleRate: 1.0,
      dataCollection: {
        genAI: {
          inputs: true,
          outputs: true,
        },
      },
    });
    initialized = true;
  }

  return { enabled: true, environment, release, dsnHost };
}

export async function flushSentry(timeoutMs = 5000): Promise<boolean> {
  if (!initialized) {
    return false;
  }
  return Sentry.flush(timeoutMs);
}

export { Sentry };
