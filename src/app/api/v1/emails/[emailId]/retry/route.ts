import { authenticateApiRequest } from "@/lib/api-key-request";
import { withApiLog } from "@/lib/request-logs";
import { messageApiServices } from "@/lib/message-api-services";
import { handleRetryMessageRequest } from "@/lib/message-http";

type EmailRetryRouteContext = {
  params: Promise<{ emailId: string }>;
};

const dependencies = {
  authenticate: authenticateApiRequest,
  services: messageApiServices,
};

export async function POST(request: Request, context: EmailRetryRouteContext) {
  const { emailId } = await context.params;
  return withApiLog(request, dependencies, async (scoped) => handleRetryMessageRequest(request, emailId, scoped));
}
