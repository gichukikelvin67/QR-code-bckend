
import { z } from "zod";

export const orderIdParamsSchema = z.object({
  orderId: z.string().uuid(),
});

export const orderListQuerySchema = z.object({
  status: z
    .enum([
      "PENDING",
      "ACCEPTED",
      "PREPARING",
      "READY",
      "SERVED",
      "CANCELLED",
    ])
    .optional(),
});
export const updateOrderStatusSchema = z.object({
  status: z.enum([
    "ACCEPTED",
    "PREPARING",
    "READY",
    "SERVED",
    "CANCELLED",
  ]),
});
export const createStaffOrderSchema = z.object({
  tableId: z.string().uuid(),

  sessionId: z.string().uuid(),

  items: z
    .array(
      z.object({
        menuItemId: z.string().uuid(),
        quantity: z.number().int().min(1).max(50),
        notes: z.string().trim().max(300).optional().nullable(),
      }).strict()
    )
    .min(1)
    .max(30)
    .refine(
      (items) =>
        new Set(items.map((item) => item.menuItemId)).size ===
        items.length,
      {
        message: "Each menu item must appear only once. Adjust its quantity instead.",
      }
    ),

  notes: z.string().trim().max(1000).optional().nullable(),
}).strict();
