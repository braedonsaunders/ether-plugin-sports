import type { HostedRequest, HostedResponse } from "./sports/contract.ts";
import { createSportsHandler } from "./sports/handler.ts";

const sports = createSportsHandler();

export function handle(request: HostedRequest): HostedResponse {
  return sports(request);
}

(globalThis as unknown as { handle?: typeof handle }).handle = handle;
