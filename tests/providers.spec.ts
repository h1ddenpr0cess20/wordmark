import { test } from "node:test";
import assert from "node:assert/strict";

import {
  isLocalService,
  isCloudService,
  serviceSupportsReasoning,
  supportsResponseIncludeFields,
  usesServerManagedTools,
  instructionMessageRole,
  ttsSupportsInstructions,
  usesDirectFileUpload,
  directUploadPurpose,
  extractsDocumentsClientSide,
  supportsResponseStorage,
  usesEmbeddingRetrieval,
} from "../src/ts/services/providers.ts";

test("isLocalService is true only for local-server providers", () => {
  assert.equal(isLocalService("lmstudio"), true);
  assert.equal(isLocalService("ollama"), true);
  assert.equal(isLocalService("openai"), false);
  assert.equal(isLocalService("xai"), false);
  assert.equal(isLocalService("unknown"), false);
  assert.equal(isLocalService(null), false);
  assert.equal(isLocalService(undefined), false);
});

test("isCloudService is true only for hosted providers", () => {
  assert.equal(isCloudService("openai"), true);
  assert.equal(isCloudService("xai"), true);
  assert.equal(isCloudService("openrouter"), true);
  assert.equal(isCloudService("lmstudio"), false);
  assert.equal(isCloudService("ollama"), false);
  assert.equal(isCloudService("unknown"), false);
  assert.equal(isCloudService(null), false);
});

test("serviceSupportsReasoning is false only for xai", () => {
  assert.equal(serviceSupportsReasoning("openai"), true);
  assert.equal(serviceSupportsReasoning("openrouter"), true);
  assert.equal(serviceSupportsReasoning("lmstudio"), true);
  assert.equal(serviceSupportsReasoning("ollama"), true);
  assert.equal(serviceSupportsReasoning("xai"), false);
});

test("supportsResponseIncludeFields is true only for OpenAI", () => {
  assert.equal(supportsResponseIncludeFields("openai"), true);
  assert.equal(supportsResponseIncludeFields("xai"), false);
  assert.equal(supportsResponseIncludeFields("openrouter"), false);
  assert.equal(supportsResponseIncludeFields("lmstudio"), false);
  assert.equal(supportsResponseIncludeFields("ollama"), false);
});

test("usesServerManagedTools is true only for xai", () => {
  assert.equal(usesServerManagedTools("xai"), true);
  assert.equal(usesServerManagedTools("openai"), false);
  assert.equal(usesServerManagedTools("openrouter"), false);
  assert.equal(usesServerManagedTools("lmstudio"), false);
  assert.equal(usesServerManagedTools("ollama"), false);
});

test("instructionMessageRole is 'system' for xai and 'developer' otherwise", () => {
  assert.equal(instructionMessageRole("xai"), "system");
  assert.equal(instructionMessageRole("openai"), "developer");
  assert.equal(instructionMessageRole("openrouter"), "developer");
  assert.equal(instructionMessageRole("lmstudio"), "developer");
  assert.equal(instructionMessageRole("ollama"), "developer");
  assert.equal(instructionMessageRole(null), "developer");
  assert.equal(instructionMessageRole(undefined), "developer");
});

test("ttsSupportsInstructions is false only for xai", () => {
  assert.equal(ttsSupportsInstructions("openai"), true);
  assert.equal(ttsSupportsInstructions("xai"), false);
  assert.equal(ttsSupportsInstructions("openrouter"), true);
  assert.equal(ttsSupportsInstructions(null), true);
  assert.equal(ttsSupportsInstructions(undefined), true);
});

test("usesDirectFileUpload is true for the hosted Responses API providers", () => {
  assert.equal(usesDirectFileUpload("xai"), true);
  assert.equal(usesDirectFileUpload("openai"), true);
  assert.equal(usesDirectFileUpload("openrouter"), false);
  assert.equal(usesDirectFileUpload("lmstudio"), false);
  assert.equal(usesDirectFileUpload(null), false);
  assert.equal(usesDirectFileUpload(undefined), false);
});

test("directUploadPurpose scopes OpenAI model inputs to user_data", () => {
  assert.equal(directUploadPurpose("openai"), "user_data");
  assert.equal(directUploadPurpose("xai"), "assistants");
  assert.equal(directUploadPurpose(null), "assistants");
});

test("supportsResponseStorage is false for openrouter and the stateless compatible servers", () => {
  assert.equal(supportsResponseStorage("openai"), true);
  assert.equal(supportsResponseStorage("xai"), true);
  assert.equal(supportsResponseStorage("lmstudio"), true);
  assert.equal(supportsResponseStorage("ollama"), true);
  assert.equal(supportsResponseStorage("openrouter"), false);
  assert.equal(supportsResponseStorage("llamacpp"), false);
  assert.equal(supportsResponseStorage("custom"), false);
  assert.equal(supportsResponseStorage(null), true);
  assert.equal(supportsResponseStorage(undefined), true);
});

test("extractsDocumentsClientSide is true for local providers and openrouter", () => {
  assert.equal(extractsDocumentsClientSide("lmstudio"), true);
  assert.equal(extractsDocumentsClientSide("ollama"), true);
  assert.equal(extractsDocumentsClientSide("openrouter"), true);
  assert.equal(extractsDocumentsClientSide("openai"), false);
  assert.equal(extractsDocumentsClientSide("xai"), false);
  assert.equal(extractsDocumentsClientSide(null), false);
  assert.equal(extractsDocumentsClientSide(undefined), false);
});

test("usesEmbeddingRetrieval excludes openrouter from the embedding-backed index", () => {
  assert.equal(usesEmbeddingRetrieval("lmstudio"), true);
  assert.equal(usesEmbeddingRetrieval("ollama"), true);
  assert.equal(usesEmbeddingRetrieval("openrouter"), false);
  assert.equal(usesEmbeddingRetrieval("openai"), false);
  assert.equal(usesEmbeddingRetrieval("xai"), false);
  assert.equal(usesEmbeddingRetrieval(null), false);
  assert.equal(usesEmbeddingRetrieval(undefined), false);
});

test("llama.cpp gets a system instruction message; a custom endpoint gets developer", () => {
  assert.equal(instructionMessageRole("llamacpp"), "system");
  assert.equal(instructionMessageRole("custom"), "developer");
});

test("llama.cpp and custom endpoints are treated as self-hosted, key-optional services", () => {
  for (const key of ["llamacpp", "custom"]) {
    assert.equal(isLocalService(key), true, key);
    assert.equal(isCloudService(key), false, key);
    assert.equal(supportsResponseIncludeFields(key), false, key);
    assert.equal(usesServerManagedTools(key), false, key);
    assert.equal(usesDirectFileUpload(key), false, key);
    assert.equal(extractsDocumentsClientSide(key), true, key);
    assert.equal(usesEmbeddingRetrieval(key), true, key);
  }
});
