
import prisma from "../../config/database.js";
import { getSocketInstance } from "../../sockets/socket-instance.js";
import { synchronizeOrderStatus } from "../orders/order-status.service.js";

const preparationTransitions = {
  PENDING: "PREPARING",
  PREPARING: "READY",
};

function createError(message, statusCode) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

export async function getPreparationQueue(restaurantId, station) {
  return prisma.orderItem.findMany({
    where: {
      station,
      preparationStatus: {
        in: ["PENDING", "PREPARING", "READY"],
      },
      order: {
        is: {
          restaurantId,
          status: {
            not: "CANCELLED",
          },
        },
      },
    },
    select: {
      id: true,
      itemName: true,
      itemImageUrl: true,
      quantity: true,
      notes: true,
      station: true,
      preparationStatus: true,
      createdAt: true,
      preparationStartedAt: true,
      preparationReadyAt: true,
      order: {
        select: {
          id: true,
          orderNumber: true,
          source: true,
          status: true,
          createdAt: true,
          session: {
            select: {
              table: {
                select: {
                  tableNumber: true,
                },
              },
            },
          },
        },
      },
    },
    orderBy: {
      createdAt: "asc",
    },
  });
}

function getKenyaDayRange() {
  // Kenya uses UTC+3 and does not observe daylight saving time.
  const now = new Date();

  const kenyaDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Nairobi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);

  const start = new Date(`${kenyaDate}T00:00:00+03:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);

  return { start, end };
}

export async function getPreparationPerformance(restaurantId, station) {
  const { start, end } = getKenyaDayRange();

  const items = await prisma.orderItem.findMany({
    where: {
      station,
      order: {
        is: {
          restaurantId,
          status: {
            not: "CANCELLED",
          },
        },
      },
      OR: [
        {
          preparationStatus: {
            in: ["PENDING", "PREPARING"],
          },
        },
        {
          preparationReadyAt: {
            gte: start,
            lt: end,
          },
        },
      ],
    },
    select: {
      preparationStatus: true,
      preparationStartedAt: true,
      preparationReadyAt: true,
    },
  });

  const pending = items.filter(
    (item) => item.preparationStatus === "PENDING"
  ).length;

  const preparing = items.filter(
    (item) => item.preparationStatus === "PREPARING"
  ).length;

  const completedToday = items.filter(
    (item) =>
      item.preparationReadyAt &&
      item.preparationReadyAt >= start &&
      item.preparationReadyAt < end
  );

  const durations = completedToday
    .filter(
      (item) =>
        item.preparationStartedAt &&
        item.preparationReadyAt >= item.preparationStartedAt
    )
    .map(
      (item) =>
        (item.preparationReadyAt - item.preparationStartedAt) / 60000
    );

  const averagePreparationMinutes =
    durations.length > 0
      ? Math.round(
          durations.reduce((total, duration) => total + duration, 0) /
            durations.length
        )
      : null;

  return {
    pending,
    preparing,
    completedToday: completedToday.length,
    averagePreparationMinutes,
    measuredPreparationTimes: durations.length,
  };
}


export async function updatePreparationStatus({
  restaurantId,
  itemId,
  station,
  newStatus,
}) {
  const currentItem = await prisma.orderItem.findFirst({
    where: {
      id: itemId,
      station,
      order: {
        is: {
          restaurantId,
          status: {
            not: "CANCELLED",
          },
        },
      },
    },
    select: {
      id: true,
      preparationStatus: true,
      order: {
        select: {
          id: true,
          orderNumber: true,
          session: {
            select: {
              table: {
                select: {
                  tableNumber: true,
                },
              },
            },
          },
        },
      },
    },
  });

  if (!currentItem) {
    throw createError("Preparation item not found.", 404);
  }

  const expectedNextStatus =
    preparationTransitions[currentItem.preparationStatus];

  if (expectedNextStatus !== newStatus) {
    throw createError(
      `Cannot move item from ${currentItem.preparationStatus} to ${newStatus}.`,
      409
    );
  }

  const updatedItem = await prisma.$transaction(async (tx) => {
    const now = new Date();

    const result = await tx.orderItem.updateMany({
      where: {
        id: itemId,
        station,
        preparationStatus: currentItem.preparationStatus,
        order: {
          is: {
            restaurantId,
            status: {
              not: "CANCELLED",
            },
          },
        },
      },
      data: {
        preparationStatus: newStatus,
        ...(newStatus === "PREPARING" && {
          preparationStartedAt: now,
        }),
        ...(newStatus === "READY" && {
          preparationReadyAt: now,
        }),
      },
    });

    if (result.count !== 1) {
      throw createError(
        "The item was updated by another staff member. Refresh the queue and try again.",
        409
      );
    }

    await synchronizeOrderStatus(tx, currentItem.order.id);

    return tx.orderItem.findFirst({
      where: {
        id: itemId,
        station,
        order: {
          is: {
            restaurantId,
          },
        },
      },
      select: {
        id: true,
        itemName: true,
        itemImageUrl: true,
        quantity: true,
        station: true,
        preparationStatus: true,
        preparationStartedAt: true,
        preparationReadyAt: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            status: true,
          },
        },
      },
    });
  });

  const io = getSocketInstance();

  if (io && updatedItem) {
    io.to(`restaurant:${restaurantId}:${station.toLowerCase()}`).emit(
      "preparation:status-updated",
      {
        itemId: updatedItem.id,
        itemName: updatedItem.itemName,
        itemImageUrl: updatedItem.itemImageUrl,
        quantity: updatedItem.quantity,
        station,
        preparationStatus: updatedItem.preparationStatus,
        preparationStartedAt: updatedItem.preparationStartedAt,
        preparationReadyAt: updatedItem.preparationReadyAt,
        orderId: updatedItem.order.id,
        orderNumber: updatedItem.order.orderNumber,
        orderStatus: updatedItem.order.status,
        tableNumber: currentItem.order.session.table.tableNumber,
      }
    );

    if (newStatus === "READY") {
      io.to(`restaurant:${restaurantId}:service`).emit(
        "service:item-ready",
        {
          itemId: updatedItem.id,
          itemName: updatedItem.itemName,
          itemImageUrl: updatedItem.itemImageUrl,
          quantity: updatedItem.quantity,
          station: updatedItem.station,
          preparationStatus: updatedItem.preparationStatus,
          orderId: updatedItem.order.id,
          orderNumber: updatedItem.order.orderNumber,
          tableNumber:
            currentItem.order.session.table.tableNumber,
        }
      );
    }
  }

  return updatedItem;
}
