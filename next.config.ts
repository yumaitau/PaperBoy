import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  experimental: {
    serverActions: {
      // HTML and text each accept 2 MiB of UTF-16 code units. Allow their
      // UTF-8 bytes together, plus multipart metadata and the other fields.
      bodySizeLimit: "16mb",
    },
  },
};

export default nextConfig;
