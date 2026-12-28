import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  turbopack: {
    rules: {
      // `import spec from "../openapi.yaml?raw"` (see src/lib/openapi-document.ts)
      "*.yaml": {
        loaders: ["./scripts/raw-text-loader.cjs"],
        as: "*.js",
      },
    },
  },
  experimental: {
    serverActions: {
      // HTML and text each accept 2 MiB of UTF-16 code units. Allow their
      // UTF-8 bytes together, plus multipart metadata and the other fields.
      bodySizeLimit: "16mb",
    },
  },
};

export default nextConfig;
