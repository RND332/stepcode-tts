import test from "node:test";
import assert from "node:assert/strict";
import { authFromEnv, endpointForBaseUrl, PAYGO_SPEECH_ENDPOINT, resolveSpeechAuth, STEP_PLAN_SPEECH_ENDPOINT } from "../src/auth.ts";

function context(auth: unknown, provider: unknown = {}) {
  return { modelRegistry: {
    getProviderAuth: async () => auth,
    getProvider: async () => provider,
    getApiKeyForProvider: async () => undefined,
  } };
}

test("provider auth takes precedence over environment and selects the platform endpoint", async () => {
  const auth = await resolveSpeechAuth(context({ apiKey: "provider-key", headers: { "x-provider": "yes" }, baseUrl: "https://api.stepfun.ai/v1" }), { STEPFUN_API_KEY: "env-key" });
  assert.equal(auth?.apiKey, "provider-key");
  assert.equal(auth?.endpoint, PAYGO_SPEECH_ENDPOINT);
  assert.deepEqual(auth?.headers, { "x-provider": "yes" });
});

test("Step Plan base URL selects the exact Step Plan endpoint", async () => {
  const auth = await resolveSpeechAuth(context({ apiKey: "plan-key", baseUrl: "https://api.stepfun.ai/step_plan/v1/" }));
  assert.equal(auth?.endpoint, STEP_PLAN_SPEECH_ENDPOINT);
  assert.equal(endpointForBaseUrl("https://api.stepfun.ai/step_plan/v1"), STEP_PLAN_SPEECH_ENDPOINT);
  assert.equal(endpointForBaseUrl("https://api.stepfun.ai/v1"), PAYGO_SPEECH_ENDPOINT);
  assert.equal(endpointForBaseUrl("https://api.stepfun.ai/step_plan"), STEP_PLAN_SPEECH_ENDPOINT);
});

test("provider profile base URL is used when auth omits it", async () => {
  const auth = await resolveSpeechAuth(context({ apiKey: "plan-key" }, { baseUrl: "https://api.stepfun.ai/step_plan/v1" }));
  assert.equal(auth?.endpoint, STEP_PLAN_SPEECH_ENDPOINT);
});

test("StepCode AuthResult nesting and active model base URL are supported", async () => {
  const auth = await resolveSpeechAuth({
    model: { baseUrl: "https://api.stepfun.ai/step_plan/v1" },
    modelRegistry: {
      getProviderAuth: async () => ({ auth: { apiKey: "nested-key", headers: { "x-test": "yes" } }, source: "OAuth" }),
      getProvider: async () => ({}),
    },
  });
  assert.equal(auth?.apiKey, "nested-key");
  assert.equal(auth?.endpoint, STEP_PLAN_SPEECH_ENDPOINT);
  assert.deepEqual(auth?.headers, { "x-test": "yes" });
});

test("environment is the fallback and non-StepFun provider URLs never receive provider credentials", async () => {
  assert.equal(authFromEnv({}) , undefined);
  assert.equal(authFromEnv({ STEPFUN_API_KEY: "env-key" })?.endpoint, PAYGO_SPEECH_ENDPOINT);
  for (const baseUrl of ["https://evil.example/v1", "https://api.stepfun.ai.evil.example/v1", "https://api.stepfun.ai@evil.example/v1", "http://api.stepfun.ai/v1", "https://api.stepfun.ai:444/v1"]) {
    assert.equal(endpointForBaseUrl(baseUrl), undefined, baseUrl);
    const auth = await resolveSpeechAuth(context({ apiKey: "provider-key", baseUrl }), { STEPFUN_API_KEY: "env-key" });
    assert.equal(auth?.apiKey, "env-key", baseUrl);
    assert.equal(auth?.endpoint, PAYGO_SPEECH_ENDPOINT, baseUrl);
    assert.equal(await resolveSpeechAuth(context({ apiKey: "provider-key", baseUrl }), {}), undefined, baseUrl);
  }
});

test("getApiKeyForProvider is used when provider auth has no key", async () => {
  const ctx = { modelRegistry: {
    getProviderAuth: async () => ({ baseUrl: "https://api.stepfun.ai/v1", headers: { "x-test": "ok" } }),
    getApiKeyForProvider: async () => "resolved-key",
  } };
  const auth = await resolveSpeechAuth(ctx, { STEPFUN_API_KEY: "env-key" });
  assert.equal(auth?.apiKey, "resolved-key");
  assert.deepEqual(auth?.headers, { "x-test": "ok" });
});

test("malformed credentials are rejected without exposing their value", async () => {
  for (const key of ["", " key", "key ", "key\n", "key\u0000value"]) {
    assert.equal(authFromEnv({ STEPFUN_API_KEY: key }), undefined);
    assert.equal(await resolveSpeechAuth(context({ apiKey: key }), {}), undefined);
  }
});
