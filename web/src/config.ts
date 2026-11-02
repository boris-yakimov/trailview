export interface RuntimeConfig {
  region: string;
  authority: string;
  clientId: string;
  cognitoDomain: string;
  identityProvider: string | null;
  apiBase: string;
}

/** Loaded at runtime from /config.json (written by the CDK deployment). */
export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  const res = await fetch("/config.json", { cache: "no-store" });
  if (!res.ok) throw new Error(`config.json: HTTP ${res.status}`);
  return (await res.json()) as RuntimeConfig;
}
