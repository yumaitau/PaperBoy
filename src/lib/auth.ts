import "server-only";

import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { nextCookies } from "better-auth/next-js";
import { twoFactor } from "better-auth/plugins";
import { db } from "@/db";
import * as schema from "@/db/schema";
import { consumeAuthRateLimit, forgetTrustedDevices } from "@/lib/auth-rate-limits";
import {
  accountAllowedFor,
  canCreateAccountForEmail,
  ensureDefaultOrganization,
  FIRST_ACCOUNT_ID,
} from "@/lib/organizations";
import { isOrganizationInvitationId } from "@/lib/organization-invite-access";
import { configuredPasskeys } from "@/lib/passkey-configuration";
import {
  defaultApplicationTimeZone,
  effectiveUserTimeZone,
} from "@/lib/timezone-policy";
import { checkedProfile } from "@/lib/user-profile";

const secret = process.env.BETTER_AUTH_SECRET;
const baseURL = process.env.BETTER_AUTH_URL;

if (!secret || secret.length < 32) {
  throw new Error("BETTER_AUTH_SECRET must be at least 32 characters");
}

if (!baseURL) {
  throw new Error("BETTER_AUTH_URL is required");
}

// The callback carries an independent emailed token, never the public record ID.
function signUpInvitationToken(context: unknown): string | null {
  const body = (context as { body?: { callbackURL?: unknown } } | null)?.body;
  const match = /^\/invite\/([^/?#]+)(?:[?#]|$)/.exec(
    typeof body?.callbackURL === "string" ? body.callbackURL : "",
  );
  return match && isOrganizationInvitationId(match[1]) ? match[1] : null;
}

const FORGETS_DEVICES = new Set(["/change-password", "/two-factor/disable"]);

export const auth = betterAuth({
  appName: "PaperBoy",
  baseURL,
  secret,
  // D1 is SQLite. The adapter reaches `db` lazily (per query), so the lazy
  // proxy in src/db/index.ts resolves the Worker binding at request time.
  // `transaction: false` (also the adapter default) is required: D1 rejects
  // BEGIN/COMMIT, and the sqlite provider never takes the MySQL-only
  // db.transaction fallbacks in create/consumeOne/incrementOne.
  database: drizzleAdapter(db, {
    provider: "sqlite",
    schema,
    transaction: false,
    usePlural: true,
  }),
  emailAndPassword: {
    disableSignUp: false,
    enabled: true,
  },
  // Nothing here uses it, and it would let whoever finds a session open try
  // passwords with only the general limit.
  disabledPaths: ["/verify-password"],
  advanced: {
    ipAddress: {
      // Cloudflare sets CF-Connecting-IP and clients cannot override it, unlike
      // X-Forwarded-For, which only serves runs behind another proxy.
      ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
    },
  },
  // Better Auth enables this only when NODE_ENV is "production" at run time,
  // which Workers does not set, so password guessing would be unlimited.
  rateLimit: { customStorage: { consume: consumeAuthRateLimit }, enabled: true },
  hooks: {
    // The hook below refuses an account without an invitation, but only after
    // Better Auth has said that an address already has one, to anybody who asks.
    before: createAuthMiddleware(async (context) => {
      const email: unknown = context.path === "/sign-up/email" ? context.body?.email : null;
      if (typeof email !== "string") return;
      if (await canCreateAccountForEmail(email, signUpInvitationToken(context))) return;
      throw new APIError("BAD_REQUEST", {
        code: "FAILED_TO_CREATE_USER",
        message: "Failed to create user",
      });
    }),
    // Better Auth forgets only the browser that makes the change. Whoever does this
    // because a device is lost means that one above all.
    after: createAuthMiddleware(async (context) => {
      if (!FORGETS_DEVICES.has(context.path) || context.context.returned instanceof APIError) return;
      const userId = (context.context.newSession ?? context.context.session)?.user.id;
      if (userId) await forgetTrustedDevices(userId);
    }),
  },
  databaseHooks: {
    user: {
      update: {
        before: async (changes) => ({ data: checkedProfile(changes) }),
      },
      create: {
        before: async (user, context) => {
          const allowed = await accountAllowedFor(user.email, signUpInvitationToken(context));
          if (!allowed) return false;
          const profile = checkedProfile(user);
          return { data: allowed === "first" ? { ...profile, id: FIRST_ACCOUNT_ID } : profile };
        },
        after: async (user, context) => {
          try {
            await ensureDefaultOrganization({
              activeOrgId:
                typeof user.activeOrgId === "string" ? user.activeOrgId : null,
              defaultOrgId:
                typeof user.defaultOrgId === "string"
                  ? user.defaultOrgId
                  : null,
              id: user.id,
              name: user.name,
            });
          } catch (error) {
            if (context) {
              context.context.logger.error(
                "Failed to provision a default organization; the next authenticated request will retry",
                error,
              );
            } else {
              console.error(
                "Failed to provision a default organization; the next authenticated request will retry",
              );
            }
          }
        },
      },
    },
  },
  user: {
    additionalFields: {
      activeOrgId: {
        type: "string",
        input: false,
        required: false,
      },
      defaultOrgId: {
        type: "string",
        input: false,
        required: false,
      },
      timezone: {
        type: "string",
        defaultValue: defaultApplicationTimeZone(),
        required: true,
        transform: {
          input: effectiveUserTimeZone,
        },
      },
    },
  },
  plugins: [
    twoFactor({
      accountLockout: {
        durationSeconds: 15 * 60,
        enabled: true,
        maxFailedAttempts: 5,
      },
      allowPasswordless: true,
      issuer: "PaperBoy",
      skipVerificationOnEnable: false,
      trustDeviceMaxAge: 30 * 24 * 60 * 60,
      twoFactorCookieMaxAge: 10 * 60,
    }),
    passkey(configuredPasskeys()),
    nextCookies(),
  ],
});
