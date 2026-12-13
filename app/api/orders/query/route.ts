import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getClientIp, maskOrderNo, rateLimit } from "@/lib/security";

export const dynamic = "force-dynamic";

const QUERY_LIMIT = 20;      // 每分钟最多 20 次查询
const QUERY_WINDOW_SEC = 60;

export async function GET(req: Request) {
  const ip = getClientIp(req);

  // 防止通过遍历邮箱/订单号批量爬取
  const rl = await rateLimit(`lookup:${ip}`, QUERY_LIMIT, QUERY_WINDOW_SEC);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: `查询过于频繁，请 ${rl.retryAfterSec} 秒后再试` },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  const { searchParams } = new URL(req.url);
  const q = searchParams.get("q");

  if (!q || q.trim().length === 0) {
    return NextResponse.json({ error: "请输入查询关键词" }, { status: 400 });
  }

  const keyword = q.trim();

  try {
    // 1. 订单号精确匹配：订单号本身即凭证，可以完整返回
    const orderByNo = await prisma.order.findUnique({
      where: { orderNo: keyword },
      select: {
        orderNo: true,
        status: true,
        totalAmount: true,
        createdAt: true,
        product: { select: { name: true } }
      }
    });

    if (orderByNo) {
      return NextResponse.json([{ ...orderByNo, masked: false }]);
    }

    // 2. 联系方式匹配：只返回脱敏订单号。
    //    如果这里返回完整订单号，任何人都能拿别人邮箱查到订单号，
    //    再打开 /orders/<订单号> 直接读取卡密。
    const ordersByEmail = await prisma.order.findMany({
      where: { email: keyword },
      orderBy: { createdAt: 'desc' },
      take: 10,
      select: {
        orderNo: true,
        status: true,
        totalAmount: true,
        createdAt: true,
        product: { select: { name: true } }
      }
    });

    return NextResponse.json(
      ordersByEmail.map((o) => ({
        ...o,
        orderNo: maskOrderNo(o.orderNo),
        masked: true
      }))
    );
  } catch (error) {
    console.error("Order query error:", error);
    return NextResponse.json({ error: "系统错误" }, { status: 500 });
  }
}
