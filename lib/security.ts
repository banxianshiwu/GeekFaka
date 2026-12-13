import crypto from "crypto";
import { prisma } from "@/lib/prisma";

/**
 * 取真实客户端 IP。
 *
 * 优先级：x-real-ip（Vercel 平台写入，客户端伪造会被覆盖）
 *        > x-forwarded-for 第一项（兜底）
 *
 * 不能直接信任 x-forwarded-for 最左边一项：客户端可以自己带一个
 * 伪造的 XFF，如果平台只是追加，最左项就是攻击者可控的，
 * 每次换一个值就能绕过限流。
 */
export function getClientIp(req: Request): string {
  const h = req.headers;

  const real = h.get("x-real-ip")?.trim();
  if (real) return real;

  const xff = h.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }

  return "unknown";
}

/**
 * 常量时间字符串比较。
 * 先各自 sha256 再 timingSafeEqual，避免长度差异泄露信息，
 * 也避免直接比较明文带来的计时侧信道。
 */
export function safeEqual(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false;
  const ha = crypto.createHash("sha256").update(a).digest();
  const hb = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSec: number;
  count: number;
}

/**
 * 基于数据库的固定窗口限流。
 *
 * 为什么不放内存：Vercel 是无状态函数，同一时刻可能有多个实例，
 * 进程内计数既不共享也不持久。数据库是唯一可靠共享状态，
 * 因此计数存在 SystemSetting（key 前缀 rl:）。
 *
 * 并发下极端情况可能多放过一两次，对防爆破足够。
 */
export async function rateLimit(
  bucket: string,
  limit: number,
  windowSec: number,
  lockSec: number = windowSec
): Promise<RateLimitResult> {
  const key = `rl:${bucket}`;
  const now = Date.now();

  let count = 0;
  let start = now;
  let blockedUntil = 0;

  try {
    const row = await prisma.systemSetting.findUnique({ where: { key } });
    if (row?.value) {
      const parsed = JSON.parse(row.value);
      count = Number(parsed.count) || 0;
      start = Number(parsed.start) || now;
      blockedUntil = Number(parsed.blockedUntil) || 0;
    }
  } catch {
    // 读失败就按新窗口处理，不阻塞业务
  }

  if (blockedUntil > now) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSec: Math.ceil((blockedUntil - now) / 1000),
      count,
    };
  }

  if (now - start > windowSec * 1000) {
    count = 0;
    start = now;
  }

  count += 1;
  const nextBlockedUntil = count > limit ? now + lockSec * 1000 : 0;
  const payload = JSON.stringify({ count, start, blockedUntil: nextBlockedUntil });

  try {
    await prisma.systemSetting.upsert({
      where: { key },
      create: { key, value: payload, description: "rate limit counter" },
      update: { value: payload },
    });
  } catch {
    // 写失败不影响主流程
  }

  const allowed = count <= limit;
  return {
    allowed,
    remaining: Math.max(0, limit - count),
    retryAfterSec: allowed
      ? 0
      : Math.ceil(((nextBlockedUntil || now + lockSec * 1000) - now) / 1000),
    count,
  };
}

/** 操作成功后清空该 bucket 的计数（例如登录成功后） */
export async function resetRateLimit(bucket: string): Promise<void> {
  try {
    await prisma.systemSetting.delete({ where: { key: `rl:${bucket}` } });
  } catch {
    // 不存在就算了
  }
}

/** 订单号脱敏：保留前 3 位和后 4 位，中间打码 */
export function maskOrderNo(orderNo: string): string {
  if (!orderNo || orderNo.length <= 8) return "****";
  return `${orderNo.slice(0, 3)}****${orderNo.slice(-4)}`;
}
