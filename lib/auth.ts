import { cookies } from "next/headers";
import { prisma } from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { SignJWT, jwtVerify } from "jose";
import { safeEqual } from "@/lib/security";

const COOKIE_NAME = process.env.COOKIE_NAME || "geekfaka_admin_session";
const SESSION_DURATION = 60 * 60 * 24 * 30; // 30 Days
const log = logger.child({ module: 'Auth' });

// 不再回退到硬编码默认密钥；优先用环境变量，其次数据库 admin_password，均为空时拒绝签发和验签
async function getJwtSecret(): Promise<Uint8Array | null> {
  const envSecret = process.env.JWT_SECRET || process.env.ADMIN_PASSWORD;
  if (envSecret) return new TextEncoder().encode(envSecret);

  const dbSetting = await prisma.systemSetting.findUnique({
    where: { key: "admin_password" }
  });
  if (dbSetting?.value) return new TextEncoder().encode(dbSetting.value);

  return null;
}

function getCookieOptions() {
  const isSecure =
    process.env.ENABLE_SECURE_COOKIE !== undefined
      ? process.env.ENABLE_SECURE_COOKIE === "true"
      : process.env.NODE_ENV === "production";
  return { 
    httpOnly: true, 
    secure: isSecure, 
    maxAge: SESSION_DURATION,
    sameSite: "lax" as const,
    path: "/"
  };
}

export async function isAuthenticated() {
  try {
    const secret = await getJwtSecret();
    if (!secret) {
      log.error("Auth failed: no JWT_SECRET or admin password configured");
      return false;
    }

    const cookieStore = cookies();
    const session = cookieStore.get(COOKIE_NAME);
    
    if (!session?.value) return false;

    // Verify JWT with clock tolerance to handle slight server time drifts
    const { payload } = await jwtVerify(session.value, secret, {
      clockTolerance: "1m"
    });
    
    if (payload.role !== "admin") {
      log.warn("Auth failed: Invalid role in token");
      return false;
    }

    return true;
  } catch (error: any) {
    // Log the specific error to help troubleshooting
    // Important: check your server/docker logs for this message
    log.error({ err: error.message, code: error.code }, "JWT verification failed");
    return false;
  }
}

export async function login(password: string) {
  const dbSetting = await prisma.systemSetting.findUnique({
    where: { key: "admin_password" }
  });

  const validPassword = dbSetting?.value || process.env.ADMIN_PASSWORD;

  // 关键：没配置任何密码时必须拒绝，否则 password 和 validPassword 同为
  // undefined 会被判定相等，等于空密码即可登录。
  if (!validPassword) {
    log.error("Admin login rejected: no password configured (DB + ADMIN_PASSWORD both empty)");
    return false;
  }

  // 常量时间比较，避免计时侧信道猜密码
  if (!safeEqual(password, validPassword)) {
    log.warn("Admin login failed: Invalid password");
    return false;
  }

  const secret = (await getJwtSecret()) || new TextEncoder().encode(validPassword);

  // JWT 自身带过期时间，不再只依赖 Cookie maxAge。
  // Cookie 被复制到别处也无法在 30 天后继续使用。
  const token = await new SignJWT({ role: "admin" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(`${SESSION_DURATION}s`)
    .sign(secret);

  const cookieStore = cookies();
  cookieStore.set(COOKIE_NAME, token, getCookieOptions());
  log.info("Admin login successful");
  return true;
}

export async function logout() {
  const cookieStore = cookies();
  cookieStore.delete(COOKIE_NAME);
  log.info("Admin logout");
}
