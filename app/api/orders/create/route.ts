import { NextResponse } from "next/server";
import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { getPaymentAdapter } from "@/lib/payments/registry";
import { logger } from "@/lib/logger";
import { getClientIp, rateLimit } from "@/lib/security";

const log = logger.child({ module: 'OrderCreate' });
const MAX_QUANTITY_PER_ORDER = 100;

export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);
    const rl = await rateLimit(`order_create:${ip}`, 20, 60);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: `下单过于频繁，请 ${rl.retryAfterSec} 秒后再试` },
        { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
      );
    }

    const body = await req.json();
    const { productId, quantity: rawQuantity = 1, email, paymentMethod = "epay", couponCode, options } = body;

    const quantity = Number(rawQuantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_QUANTITY_PER_ORDER) {
      return NextResponse.json({ error: `购买数量必须为 1 到 ${MAX_QUANTITY_PER_ORDER} 之间的整数` }, { status: 400 });
    }

    log.info({ productId, quantity, email, paymentMethod, couponCode }, "Order creation attempt");

    if (!productId || !email) {
      return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
    }

    // 1. Check Product & Stock
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: {
        _count: {
          select: { licenses: { where: { status: "AVAILABLE" } } }
        }
      }
    });

    if (!product || !product.isActive) {
      log.warn({ productId }, "Product not found or inactive");
      return NextResponse.json({ error: "商品不存在或已下架" }, { status: 404 });
    }

    if (product._count.licenses < quantity) {
      log.warn({ productId, requested: quantity, available: product._count.licenses }, "Insufficient stock");
      return NextResponse.json({ error: "Insufficient stock" }, { status: 400 });
    }

    // 2. Handle Coupon
    let discountAmount = 0;
    let validCouponId: string | undefined = undefined;

    if (couponCode) {
      const coupon = await prisma.coupon.findUnique({
        where: { code: String(couponCode).trim().toUpperCase() }
      });

      if (!coupon || coupon.isUsed) {
        return NextResponse.json({ error: "优惠码无效或已被使用" }, { status: 400 });
      }

      // Check product binding
      if (coupon.productId && coupon.productId !== productId) {
        return NextResponse.json({ error: "该优惠码不适用于此商品" }, { status: 400 });
      }

      // Check category binding
      if (coupon.categoryId && coupon.categoryId !== product.categoryId) {
        return NextResponse.json({ error: "该优惠码不适用于此分类下的商品" }, { status: 400 });
      }
      
      const subtotal = Number(product.price) * quantity;
      if (coupon.discountType === "PERCENTAGE") {
        discountAmount = subtotal * (Number(coupon.discountValue) / 100);
      } else {
        discountAmount = Number(coupon.discountValue);
      }
      
      validCouponId = coupon.id;
    }

    // 3. Calculate Amount
    const price = Number(product.price);
    const totalAmount = Math.max(0, (price * quantity) - discountAmount);

    // 4. Create Order with high-entropy order number to prevent enumeration
    const orderNo = `HT-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;

    const order = await prisma.$transaction(async (tx) => {
      if (validCouponId) {
        const updated = await tx.coupon.updateMany({
          where: { id: validCouponId, isUsed: false },
          data: { isUsed: true, usedAt: new Date() }
        });
        if (updated.count === 0) {
          throw new Error("COUPON_ALREADY_USED");
        }
      }

      return await tx.order.create({
        data: {
          orderNo,
          email: String(email).trim(),
          productId,
          quantity,
          totalAmount,
          paymentMethod,
          status: "PENDING",
          couponId: validCouponId
        }
      });
    });
    
    log.info({ orderNo, totalAmount }, "Order created in DB");

    // 5. Initiate Payment
    try {
      const adapter = getPaymentAdapter(paymentMethod);
      const paymentIntent = await adapter.createPayment(
        orderNo, 
        totalAmount, 
        `${product.name} x${quantity}`,
        options
      );
      
      log.info({ orderNo, payUrl: paymentIntent.payUrl }, "Payment initiated");

      return NextResponse.json({ 
        success: true, 
        orderNo, 
        payUrl: paymentIntent.payUrl,
        qrCode: paymentIntent.qrCode 
      });

    } catch (payError: any) {
      log.error({ err: payError, orderNo }, "Payment initiation failed");
      // 支付初始化失败时释放优惠码并标记订单失败，防止优惠码被永久锁死
      await prisma.$transaction(async (tx) => {
        await tx.order.update({
          where: { id: order.id },
          data: { status: "FAILED", couponId: null }
        });
        if (validCouponId) {
          await tx.coupon.update({
            where: { id: validCouponId },
            data: { isUsed: false, usedAt: null }
          });
        }
      }).catch(e => log.error({ err: e, orderNo }, "Failed to rollback order/coupon"));

      return NextResponse.json({ error: "Payment initialization failed: " + payError.message }, { status: 500 });
    }

  } catch (error: any) {
    if (error?.message === "COUPON_ALREADY_USED") {
      return NextResponse.json({ error: "优惠码无效或已被使用" }, { status: 400 });
    }
    log.error({ err: error }, "Order create error");
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}
