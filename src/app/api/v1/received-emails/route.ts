import { authenticateApiRequest } from "@/lib/api-key-request";
import { withApiLog } from "@/lib/request-logs";
import {
  handleListReceivedEmailsRequest,
  handleReceiveInboundEmailRequest,
} from "@/lib/inbound-http";

export async function GET(request: Request) {
  return withApiLog(
    request,
    { authenticate: authenticateApiRequest },
    (scoped) => handleListReceivedEmailsRequest(request, scoped),
  );
}

export async function POST(request: Request) {
  return withApiLog(
    request,
    { authenticate: authenticateApiRequest },
    (scoped) => handleReceiveInboundEmailRequest(request, scoped),
  );
}
