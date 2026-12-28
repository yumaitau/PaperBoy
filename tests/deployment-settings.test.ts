import { expect, test } from "bun:test";
import config from "../cloudflare.config";
import { deploymentSettings } from "../scripts/deployment-settings";
import { cloudflareEmailSenderDomains } from "../src/lib/outbound-provider-configuration";

const D1_ID = "0b7e1c52-3a54-4c1e-9d2f-6a1f0c9e8d7b";
const production = {
  PAPERBOY_PRODUCTION_D1_ID: D1_ID,
  PAPERBOY_PRODUCTION_SENDER_DOMAINS: "mail.example.com,news.example.com",
  PAPERBOY_PRODUCTION_URL: "https://paperboy.example.com",
};

test("settings describe one deployment", () => {
  expect(deploymentSettings("production", production)).toEqual({
    d1Id: D1_ID,
    domains: ["paperboy.example.com"],
    name: "paperboy",
    publicUrl: "https://paperboy.example.com",
    senderDomains: "mail.example.com,news.example.com",
  });
  const preview = {
    PAPERBOY_PREVIEW_D1_ID: D1_ID,
    PAPERBOY_PREVIEW_SENDER_DOMAINS: "mail.example.com",
    PAPERBOY_PREVIEW_URL: "https://paperboy-preview.team.workers.dev",
  };
  // workers.dev addresses belong to the Worker already.
  expect(deploymentSettings("preview", preview)).toMatchObject({
    domains: [],
    name: "paperboy-preview",
  });
});

test("a build without settings cannot be mistaken for a real deployment", () => {
  const names = (["production", "preview"] as const).map((mode) => {
    const settings = deploymentSettings(mode, {});
    expect(settings.domains).toEqual([]);
    expect(settings.d1Id).toBe("00000000-0000-0000-0000-000000000000");
    return settings.name;
  });
  expect(names).toEqual(["paperboy-unconfigured", "paperboy-preview-unconfigured"]);
  // One deployment's settings say nothing about the other.
  expect(deploymentSettings("preview", production).name).toBe("paperboy-preview-unconfigured");
});

test("incomplete or malformed settings stop the build", () => {
  for (const key of Object.keys(production)) {
    expect(() => deploymentSettings("production", { ...production, [key]: " " })).toThrow(key);
  }
  for (const url of ["paperboy.example.com", "http://paperboy.example.com", "https://paperboy.example.com/app"]) {
    expect(() =>
      deploymentSettings("production", { ...production, PAPERBOY_PRODUCTION_URL: url }),
    ).toThrow("PAPERBOY_PRODUCTION_URL");
  }
  expect(() =>
    deploymentSettings("production", { ...production, PAPERBOY_PRODUCTION_D1_ID: "paperboy" }),
  ).toThrow("PAPERBOY_PRODUCTION_D1_ID");
});

test("a bounce or complaint is tried again for hours, not three times in a row", async () => {
  const { worker } = await (config as unknown as (input: { mode: string }) => Promise<{
    worker: { triggers: { maxRetries?: number; type: string }[] };
  }>)({ mode: "production" });
  // The consumer waits up to five minutes between tries. See worker/index.ts.
  expect(worker.triggers.find(({ type }) => type === "queue")?.maxRetries).toBeGreaterThanOrEqual(50);
});

test("a sender domain that the Worker would skip stops the build", () => {
  const settings = (senderDomains: string) =>
    deploymentSettings("production", { ...production, PAPERBOY_PRODUCTION_SENDER_DOMAINS: senderDomains }).senderDomains;
  /** What the running Worker makes of the same list. */
  const read = (list: string) => cloudflareEmailSenderDomains({ PAPERBOY_CLOUDFLARE_EMAIL_SENDER_DOMAINS: list });
  for (const list of ["mail.example.com", " Mail.Example.com , news.example.com ", "post.bücher.example", "a-b.example.co.uk"]) {
    expect(read(settings(list)), list).toHaveLength(list.split(",").length);
  }
  for (const list of [
    "a.example.com;b.example.com",
    "a.example.com b.example.com",
    "https://a.example.com",
    "@a.example.com",
    "a.example.com,b_example",
    "a.example.com,,b.example.com",
    "a.example.com,",
    "*.example.com",
    "localhost",
  ]) {
    expect(() => settings(list), list).toThrow("PAPERBOY_PRODUCTION_SENDER_DOMAINS must be domains");
  }
});
