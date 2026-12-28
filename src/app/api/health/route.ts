import { healthProblems } from "@/lib/health";

export const dynamic = "force-dynamic";

/** For an uptime monitor. Anybody may ask, so it says what is wrong and no more. */
export async function GET() {
  const problems = await healthProblems();
  return Response.json(
    problems.length === 0 ? { status: "ok" } : { problems, status: "unavailable" },
    { headers: { "Cache-Control": "no-store" }, status: problems.length === 0 ? 200 : 503 },
  );
}
