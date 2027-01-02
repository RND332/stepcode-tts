export const PAYGO_SPEECH_ENDPOINT = "https://api.stepfun.ai/v1/audio/speech";
export const STEP_PLAN_SPEECH_ENDPOINT = "https://api.stepfun.ai/step_plan/v1/audio/speech";

const authBrand: unique symbol = Symbol("stepcode-tts.auth");
export type SpeechAuth = {
  readonly [authBrand]: true;
  readonly apiKey: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly endpoint: string;
};

export interface ProviderAuthContext {
  readonly model?: { readonly baseUrl?: string };
  readonly modelRegistry?: {
    getProviderAuth?(id: string): unknown | Promise<unknown>;
    getApiKeyForProvider?(id: string): unknown | Promise<unknown>;
    getProvider?(id: string): unknown | Promise<unknown>;
  } | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validApiKey(value: unknown): value is string {
  return nonEmptyString(value) && value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value);
}

function parseHeaders(value: unknown): Record<string, string> {
  if (value instanceof Headers) return Object.fromEntries(value.entries());
  if (!isRecord(value)) return {};
  const headers: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value)) {
    if (nonEmptyString(name) && typeof headerValue === "string") headers[name] = headerValue;
  }
  return headers;
}

export function endpointForBaseUrl(value: unknown): string | undefined {
  if (!nonEmptyString(value)) return PAYGO_SPEECH_ENDPOINT;
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash) return undefined;
  const path = url.pathname.replace(/\/+$/, "");
  if (url.hostname === "api.stepfun.ai" && (path === "/step_plan" || path === "/step_plan/v1" || path.startsWith("/step_plan/v1/"))) return STEP_PLAN_SPEECH_ENDPOINT;
  if (url.hostname === "api.stepfun.ai" && (path === "" || path === "/v1" || path.startsWith("/v1/"))) return PAYGO_SPEECH_ENDPOINT;
  return undefined;
}

function makeAuth(apiKey: string, headers: Record<string, string>, endpoint: string): SpeechAuth {
  return { [authBrand]: true, apiKey, headers, endpoint };
}

export function authFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): SpeechAuth | undefined {
  const apiKey = env.STEPFUN_API_KEY;
  return validApiKey(apiKey) ? makeAuth(apiKey, {}, PAYGO_SPEECH_ENDPOINT) : undefined;
}

export async function resolveSpeechAuth(ctx: ProviderAuthContext, env: Readonly<Record<string, string | undefined>> = process.env): Promise<SpeechAuth | undefined> {
  let authValue: unknown;
  let providerValue: unknown;
  try { authValue = await ctx.modelRegistry?.getProviderAuth?.("step"); } catch { authValue = undefined; }
  try { providerValue = await ctx.modelRegistry?.getProvider?.("step"); } catch { providerValue = undefined; }
  const authResult = isRecord(authValue) ? authValue : {};
  const authRecord = isRecord(authResult.auth) ? authResult.auth : authResult;
  const providerRecord = isRecord(providerValue) ? providerValue : {};
  const baseUrl = nonEmptyString(authRecord.baseUrl) ? authRecord.baseUrl : nonEmptyString(providerRecord.baseUrl) ? providerRecord.baseUrl : ctx.model?.baseUrl;
  const endpoint = endpointForBaseUrl(baseUrl);
  if (endpoint) {
    let apiKey = authRecord.apiKey;
    if (!validApiKey(apiKey)) {
      try { apiKey = await ctx.modelRegistry?.getApiKeyForProvider?.("step"); } catch { apiKey = undefined; }
    }
    if (validApiKey(apiKey)) return makeAuth(apiKey, parseHeaders(authRecord.headers), endpoint);
  }
  return authFromEnv(env);
}
