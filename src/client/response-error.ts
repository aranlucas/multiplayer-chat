import { z } from "zod";
import { textOrFallback } from "../shared/text-fallback";

const errorBody = z.object({ error: z.string() });

export async function responseError(response: Response, fallback: string): Promise<Error> {
  const result = errorBody.safeParse(await response.json().catch(() => null));

  return new Error(result.success ? textOrFallback(result.data.error, fallback) : fallback);
}
