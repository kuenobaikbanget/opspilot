import { expect, test } from "bun:test";
import {
  bindingAad,
  decryptEnvelope,
  decryptProviderKey,
  encryptEnvelope,
  encryptProviderKey,
  ProviderCredentialError,
  readProviderMasterKey,
} from "../packages/ai/src/credentials";
import { notificationChannelAad, NOTIFICATION_CHANNEL_AAD_DOMAIN } from "../packages/ai/src/notifications";

const master = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const masterKey = readProviderMasterKey({ AI_PROVIDER_ENCRYPTION_KEY: master })!;
const otherKey = readProviderMasterKey({ AI_PROVIDER_ENCRYPTION_KEY: "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=" })!;
const channelId = "22222222-2222-4222-8222-222222222222";
const providerId = "33333333-3333-4333-8333-333333333333";
const webhookUrl = "https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXX";

test("channel webhook URLs round-trip through the AES-256-GCM envelope", () => {
  const envelope = encryptEnvelope(notificationChannelAad(channelId), webhookUrl, masterKey);
  expect(envelope.startsWith("v1.")).toBe(true);
  expect(envelope.split(".").length).toBe(4);
  expect(decryptEnvelope(notificationChannelAad(channelId), envelope, masterKey)).toBe(webhookUrl);
});

test("ciphertext never contains the plaintext URL or recognizable parts of it", () => {
  const envelope = encryptEnvelope(notificationChannelAad(channelId), webhookUrl, masterKey);
  expect(envelope).not.toContain(webhookUrl);
  expect(envelope).not.toContain("hooks.slack.com");
  expect(envelope).not.toContain("XXXXXXXXXXXXXXXXXXXX");
  const again = encryptEnvelope(notificationChannelAad(channelId), webhookUrl, masterKey);
  expect(again).not.toBe(envelope); // random nonce: same plaintext, different envelope
});

test("AAD binding: a channel envelope cannot be opened under another channel id or the provider domain", () => {
  const envelope = encryptEnvelope(notificationChannelAad(channelId), webhookUrl, masterKey);
  expect(() => decryptEnvelope(notificationChannelAad("44444444-4444-4444-8444-444444444444"), envelope, masterKey)).toThrow(ProviderCredentialError);
  expect(() => decryptEnvelope(bindingAad("ai-provider", channelId), envelope, masterKey)).toThrow(ProviderCredentialError);
  expect(() => decryptEnvelope(notificationChannelAad(providerId), envelope, masterKey)).toThrow(ProviderCredentialError);
});

test("wrong master key, tampered tag and malformed envelopes fail closed", () => {
  const envelope = encryptEnvelope(notificationChannelAad(channelId), webhookUrl, masterKey);
  expect(() => decryptEnvelope(notificationChannelAad(channelId), envelope, otherKey)).toThrow(ProviderCredentialError);
  const parts = envelope.split(".");
  const tamperedTag = `v1.${parts[1]}.${parts[2]}.${Buffer.from("0".repeat(16)).toString("base64url")}`;
  expect(() => decryptEnvelope(notificationChannelAad(channelId), tamperedTag, masterKey)).toThrow(ProviderCredentialError);
  expect(() => decryptEnvelope(notificationChannelAad(channelId), "v2.nope.nope.nope", masterKey)).toThrow(ProviderCredentialError);
  expect(() => decryptEnvelope(notificationChannelAad(channelId), "not-an-envelope", masterKey)).toThrow(ProviderCredentialError);
  expect(() => decryptEnvelope(notificationChannelAad(channelId), envelope, new Uint8Array(16))).toThrow(ProviderCredentialError);
});

test("non-UUID ids are rejected for AAD binding (fail closed)", () => {
  expect(() => notificationChannelAad("not-a-uuid")).toThrow(ProviderCredentialError);
  expect(() => bindingAad("notification-channel", "../../etc/passwd")).toThrow(ProviderCredentialError);
  expect(NOTIFICATION_CHANNEL_AAD_DOMAIN).toBe("notification-channel");
  expect(notificationChannelAad(channelId).toString()).toBe(`opspilot:notification-channel:v1:${channelId}`);
});

test("provider key envelopes keep their existing domain separation and format", () => {
  const apiKey = "sk-opspilot-test-only-key";
  const envelope = encryptProviderKey(providerId, apiKey, masterKey);
  expect(decryptProviderKey(providerId, envelope, masterKey)).toBe(apiKey);
  // A provider envelope is not openable as a channel envelope and vice versa.
  expect(() => decryptEnvelope(notificationChannelAad(providerId), envelope, masterKey)).toThrow(ProviderCredentialError);
  const channelEnvelope = encryptEnvelope(notificationChannelAad(providerId), apiKey, masterKey);
  expect(() => decryptProviderKey(providerId, channelEnvelope, masterKey)).toThrow(ProviderCredentialError);
  expect(() => encryptProviderKey("not-a-uuid", apiKey, masterKey)).toThrow(ProviderCredentialError);
  expect(() => encryptEnvelope(notificationChannelAad(channelId), "", masterKey)).toThrow(ProviderCredentialError);
});
