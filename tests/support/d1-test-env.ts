import { mock } from "bun:test";

// Next.js's "server-only" guard has no runtime module outside the Next build.
mock.module("server-only", () => ({}));
