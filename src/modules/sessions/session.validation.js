
import { z } from "zod";

export const openSessionSchema = z.object({
  tableId: z.string().uuid(),
  customerId:z.string().uuid().optional(),
});

export const sessionIdSchema = z.object({
  sessionId: z.string().uuid(),
});
