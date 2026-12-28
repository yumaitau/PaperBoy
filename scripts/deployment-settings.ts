import { existsSync, readFileSync } from "node:fs";
import { domainToASCII } from "node:url";
import { parseEnv } from "node:util";

/**
 * Where PaperBoy is deployed. The addresses, database, and sender domains of a
 * real deployment stay out of this repository: they come from the environment
 * or from `.env.deploy`, which Git ignores.
 */
export type DeploymentMode = "preview" | "production";

export type DeploymentSettings = {
  d1Id: string;
  /** Custom domains to attach. An address on workers.dev needs none. */
  domains: string[];
  /** The Worker's name, which its bucket and queues also start with. */
  name: string;
  /** The cloud region nearest the database, such as aws:ap-southeast-2, if it is known. */
  placementRegion: string | null;
  publicUrl: string;
  senderDomains: string;
  /** Who may sign up without an invitation. See src/lib/signup-policy.ts. */
  signUp: "false" | "first" | "true";
};

type Environment = Readonly<Record<string, string | undefined>>;

const NAMES = { preview: "paperboy-preview", production: "paperboy" } as const;
const DEPLOY_FILE = ".env.deploy";
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function readDeploymentEnvironment(): Environment {
  const file = existsSync(DEPLOY_FILE) ? parseEnv(readFileSync(DEPLOY_FILE, "utf8")) : {};
  return { ...file, ...process.env };
}

export function deploymentSettings(
  mode: DeploymentMode,
  environment: Environment = readDeploymentEnvironment(),
): DeploymentSettings {
  const setting = (name: string) => {
    const key = `PAPERBOY_${mode.toUpperCase()}_${name}`;
    return { key, value: environment[key]?.trim() ?? "" };
  };
  const url = setting("URL");
  const d1Id = setting("D1_ID");
  const senderDomains = setting("SENDER_DOMAINS");
  const missing = [url, d1Id, senderDomains].filter(({ value }) => !value);

  if (missing.length === 3) {
    // Enough to build and test. Nothing by these names exists, so deploying it
    // by mistake cannot replace a real deployment.
    return {
      d1Id: "00000000-0000-0000-0000-000000000000",
      domains: [],
      name: `${NAMES[mode]}-unconfigured`,
      placementRegion: null,
      publicUrl: "https://paperboy.example.com",
      senderDomains: "mail.example.com",
      signUp: "false",
    };
  }
  if (missing.length > 0) {
    throw new Error(
      `Set ${missing.map(({ key }) => key).join(" and ")} as well, in the environment or ${DEPLOY_FILE}.`,
    );
  }

  const address = URL.canParse(url.value) ? new URL(url.value) : null;
  if (address?.protocol !== "https:" || address.origin !== url.value) {
    throw new Error(`${url.key} must be an HTTPS address without a path, such as https://paperboy.example.com.`);
  }
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(d1Id.value)) {
    throw new Error(`${d1Id.key} must be the ID of a D1 database.`);
  }
  // The Worker skips what it cannot read, and mail from that domain would stop.
  const unreadable = senderDomains.value.split(",").filter((part) => !DOMAIN.test(domainToASCII(part.trim())));
  if (unreadable.length > 0) {
    throw new Error(
      `${senderDomains.key} must be domains with commas between them, such as mail.example.com,news.example.com. This is not one: "${unreadable[0]!.trim()}".`,
    );
  }
  const signUp = setting("SIGNUP");
  if (!["", "false", "first", "true"].includes(signUp.value)) {
    throw new Error(`${signUp.key} must be first, true, or false.`);
  }
  const placement = setting("PLACEMENT");
  if (placement.value && !/^(?:aws|azure|gcp):[a-z0-9-]+$/.test(placement.value)) {
    throw new Error(`${placement.key} must be a cloud region near the database, such as aws:ap-southeast-2.`);
  }
  return {
    d1Id: d1Id.value,
    domains: address.hostname.endsWith(".workers.dev") ? [] : [address.hostname],
    name: NAMES[mode],
    placementRegion: placement.value || null,
    publicUrl: address.origin,
    senderDomains: senderDomains.value,
    signUp: (signUp.value || "false") as DeploymentSettings["signUp"],
  };
}
