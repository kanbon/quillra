import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFreshDatabase } from "../test-support/database.js";

const CONTROLLED_ENV_KEYS = [
  "QUILLRA_ENCRYPTION_KEY",
  "EMAIL_PROVIDER",
  "EMAIL_FROM",
  "RESEND_API_KEY",
] as const;

const originalEnv = new Map(CONTROLLED_ENV_KEYS.map((key) => [key, process.env[key]]));

function restoreEnvironment() {
  for (const key of CONTROLLED_ENV_KEYS) {
    const value = originalEnv.get(key);
    if (value === undefined) {
      Reflect.deleteProperty(process.env, key);
    } else {
      process.env[key] = value;
    }
  }
}

async function sendMessage() {
  vi.resetModules();
  const { sendEmail } = await import("./mailer.js");
  const send = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
    Response.json({ id: "email-1" }),
  );
  vi.stubGlobal("fetch", send);

  await expect(
    sendEmail({
      to: "recipient@example.test",
      subject: "Your sign-in code",
      text: "Code: 123456",
    }),
  ).resolves.toEqual({ sent: true, backend: "resend", id: "email-1" });

  const request = send.mock.calls[0]?.[1];
  return JSON.parse(String(request?.body)) as Record<string, unknown>;
}

beforeEach(async () => {
  await useFreshDatabase();
  process.env.QUILLRA_ENCRYPTION_KEY = "a".repeat(64);
  process.env.EMAIL_PROVIDER = "resend";
  process.env.RESEND_API_KEY = "re_mailer_test_placeholder";
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
  restoreEnvironment();
});

describe("transactional email envelope", () => {
  it("uses the configured sender without adding bulk-mail headers", async () => {
    process.env.EMAIL_FROM = "Example CMS <mail@example.test>";

    await expect(sendMessage()).resolves.toEqual({
      from: "Example CMS <mail@example.test>",
      to: ["recipient@example.test"],
      subject: "Your sign-in code",
      text: "Code: 123456",
    });
  });

  it("uses a neutral local sender when EMAIL_FROM is not configured", async () => {
    Reflect.deleteProperty(process.env, "EMAIL_FROM");

    await expect(sendMessage()).resolves.toMatchObject({
      from: "Quillra <noreply@localhost>",
    });
  });
});

describe("sender name", () => {
  it("adds a display name to a bare address and keeps a configured one", async () => {
    const { withSenderName } = await import("./mailer.js");

    expect(withSenderName("hi@quillra.com", "Quillra")).toBe('"Quillra" <hi@quillra.com>');
    expect(withSenderName("  hi@quillra.com ", 'Studio "North"\n')).toBe(
      '"Studio North" <hi@quillra.com>',
    );
    expect(withSenderName("hi@quillra.com", "  ")).toBe('"Quillra" <hi@quillra.com>');
    expect(withSenderName("Example CMS <mail@example.test>", "Quillra")).toBe(
      "Example CMS <mail@example.test>",
    );
  });
});
