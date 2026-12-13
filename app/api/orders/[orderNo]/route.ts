import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getClientIp, rateLimit } from "@/lib/security";

export async function GET(
  req: Request,
  { params }: { params: { orderNo: string } }
) {
  const { orderNo } = params;

  // 订单号形如 HT-<毫秒时间戳>-<0~999>，可枚举性很高，
  // 必须限流，否则可以被暴力扫出来直接读取卡密。
  const ip = getClientIp(req);
  const rl = await rateLimit(`order:${ip}`, 30, 60);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: `请求过于频繁，请 ${rl.retryAfterSec} 秒后再试` },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  try {
    const order = await prisma.order.findUnique({
      where: { orderNo },
      include: {
        product: {
          select: { name: true, description: true, deliveryFormat: true }
        },
        licenses: {
          select: { id: true, code: true }
        }
      }
    });

    if (!order) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    // Security: Only expose license codes if order is PAID
    if (order.status !== "PAID") {
      // Create a sanitized order object without licenses
      const { licenses, ...safeOrder } = order;
      return NextResponse.json({ ...safeOrder, licenses: [] });
    }

    return NextResponse.json(order);
  } catch (error) {
    console.error("Fetch order error:", error);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
