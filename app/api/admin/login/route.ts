import { NextResponse } from "next/server";
import { login, logout } from "@/lib/auth";
import { getClientIp, rateLimit, resetRateLimit } from "@/lib/security";

// 10 分钟内允许 5 次失败，超过后锁 15 分钟
const LOGIN_LIMIT = 5;
const LOGIN_WINDOW_SEC = 10 * 60;
const LOGIN_LOCK_SEC = 15 * 60;

export async function POST(req: Request) {
  const ip = getClientIp(req);
  const bucket = `login:${ip}`;

  const rl = await rateLimit(bucket, LOGIN_LIMIT, LOGIN_WINDOW_SEC, LOGIN_LOCK_SEC);
  if (!rl.allowed) {
    return NextResponse.json(
      { error: `尝试过于频繁，请 ${rl.retryAfterSec} 秒后再试` },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  try {
    const { password } = await req.json();
    const success = await login(password);

    if (success) {
      await resetRateLimit(bucket);
      return NextResponse.json({ success: true });
    }

    return NextResponse.json(
      { error: "Invalid password", remaining: rl.remaining },
      { status: 401 }
    );
  } catch (error) {
    return NextResponse.json({ error: "Internal Error" }, { status: 500 });
  }
}

export async function DELETE() {
  await logout();
  return NextResponse.json({ success: true });
}
