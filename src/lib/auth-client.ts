"use client";

import { createAuthClient } from "better-auth/react";
import { passkeyClient } from "@better-auth/passkey/client";
import {
  inferAdditionalFields,
  twoFactorClient,
} from "better-auth/client/plugins";
import type { auth } from "@/lib/auth";

export const authClient = createAuthClient({
  plugins: [
    // No twoFactorPage: AuthForm goes there itself, keeping the page asked for.
    twoFactorClient(),
    passkeyClient(),
    inferAdditionalFields<typeof auth>(),
  ],
});
