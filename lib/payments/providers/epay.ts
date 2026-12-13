import { PaymentAdapter, PaymentIntent, PaymentStatus, PaymentCallbackData } from "../types";
import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { logger } from "@/lib/logger";
import { safeEqual } from "@/lib/security";

const log = logger.child({ module: 'EPayProvider' });

interface EpayConfig {
  apiUrl: string;
  pid: string;
  key: string;
  signType: "MD5" | "RSA";
  publicKey: string;
  privateKey: string;
  isEnabled: boolean;
  siteUrl: string;
}

export class EpayProvider implements PaymentAdapter {
  name = "epay";

  constructor() {}

  private async loadConfig(): Promise<EpayConfig> {
    try {
      const settings = await prisma.systemSetting.findMany({
        where: {
          key: {
            in: [
              "epay_api_url", 
              "epay_pid", 
              "epay_key", 
              "epay_sign_type", 
              "epay_public_key", 
              "epay_private_key",
              "epay_enabled",
              "epay_channels",
              "site_url"
            ] 
          }
        }
      });
      
      const config = settings.reduce((acc, curr) => {
        acc[curr.key] = curr.value;
        return acc;
      }, {} as Record<string, string>);

      let siteUrl = config.site_url || process.env.NEXT_PUBLIC_URL || "http://localhost:3000";
      if (siteUrl.endsWith("/")) siteUrl = siteUrl.slice(0, -1);

      let apiUrl = config.epay_api_url || "";
      if (apiUrl && !apiUrl.endsWith("/")) {
        apiUrl += "/";
      }

      return {
        isEnabled: config.epay_enabled === "true",
        apiUrl,
        pid: config.epay_pid || "",
        key: config.epay_key || "",
        signType: (config.epay_sign_type?.toUpperCase() === "RSA" ? "RSA" : "MD5"),
        publicKey: config.epay_public_key || "",
        privateKey: config.epay_private_key || "",
        siteUrl,
      };
    } catch (e) {
      log.error({ err: e }, "Failed to load payment config from DB");
      throw new Error("Payment configuration database error");
    }
  }

  private formatKey(key: string, type: "PUBLIC" | "PRIVATE"): string {
    if (!key) return "";
    
    let raw = key
      .replace(/-----BEGIN (RSA )?(PUBLIC|PRIVATE) KEY-----/g, "")
      .replace(/-----END (RSA )?(PUBLIC|PRIVATE) KEY-----/g, "")
      .replace(/[\s\r\n]/g, "");

    const chunks = raw.match(/.{1,64}/g);
    if (!chunks) return key;

    const body = chunks.join("\n");
    
    if (type === "PRIVATE") {
       return `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----`;
    } else {
       return `-----BEGIN PUBLIC KEY-----\n${body}\n-----END PUBLIC KEY-----`;
    }
  }

  private getParamString(params: Record<string, string>): string {
    const sortedKeys = Object.keys(params).sort();
    return sortedKeys
      .filter(k => params[k] !== "" && k !== "sign" && k !== "sign_type")
      .map(k => `${k}=${params[k]}`)
      .join("&");
  }

  private signMD5(params: Record<string, string>, key: string): string {
    const paramStr = this.getParamString(params);
    const signStr = `${paramStr}${key}`;
    return crypto.createHash("md5").update(signStr).digest("hex");
  }

  private signRSA(params: Record<string, string>, privateKey: string): string {
    const paramStr = this.getParamString(params);
    if (!privateKey) throw new Error("RSA Private Key is not configured");
    const formattedKey = this.formatKey(privateKey, "PRIVATE");
    const sign = crypto.createSign("RSA-SHA256");
    sign.update(paramStr);
    return sign.sign(formattedKey, "base64");
  }

  private sign(params: Record<string, string>, config: EpayConfig): string {
    return config.signType === "RSA"
      ? this.signRSA(params, config.privateKey)
      : this.signMD5(params, config.key);
  }

  async createPayment(
    orderNo: string, 
    amount: number, 
    description: string,
    options?: { channel?: string }
  ): Promise<PaymentIntent> {
    const config = await this.loadConfig();

    if (!config.isEnabled) {
      throw new Error("易支付渠道目前已停用，请在后台开启");
    }

    if (!config.apiUrl || !config.pid) {
      throw new Error("易支付参数未配置，请在后台设置");
    }

    const type = options?.channel || "alipay"; 
    const notifyUrl = `${config.siteUrl}/api/payments/epay/notify`;
    const returnUrl = `${config.siteUrl}/orders/${orderNo}`;

    const params: Record<string, string> = {
      pid: config.pid,
      type: type,
      out_trade_no: orderNo,
      notify_url: notifyUrl,
      return_url: returnUrl,
      name: description,
      money: amount.toFixed(2),
      sitename: "GeekFaka",
      sign_type: config.signType
    };

    const signature = this.sign(params, config);
    const queryString = new URLSearchParams({ ...params, sign: signature }).toString();
    const payUrl = `${config.apiUrl}submit.php?${queryString}`;

    log.info({ orderNo, amount, type, signType: config.signType }, "Payment URL generated");

    return {
      orderId: orderNo,
      amount: amount,
      currency: "CNY",
      payUrl: payUrl
    };
  }

  async verifyCallback(data: any, headers?: any): Promise<PaymentCallbackData> {
    const config = await this.loadConfig();
    
    if (!config.isEnabled) {
        log.warn("Received callback but payment channel is disabled");
        throw new Error("Payment channel disabled");
    }

    const { sign, sign_type, ...params } = data;
    
    if (!sign) throw new Error("Missing signature");

    // 校验商户号 pid 一致，防止跨商户伪造回调
    if (!params.pid || String(params.pid) !== String(config.pid)) {
      log.error({ receivedPid: params.pid }, "Callback PID mismatch");
      throw new Error("Invalid PID from callback");
    }

    // 强制使用后台配置的签名类型，禁止外部通过 sign_type 参数降级验签算法
    const expectedSignType = config.signType;

    log.info({ expectedSignType, incomingSignType: sign_type }, "Verifying callback signature");

    if (expectedSignType === "RSA") {
       if (!config.publicKey) throw new Error("RSA Public Key missing in settings");
       const formattedKey = this.formatKey(config.publicKey, "PUBLIC");
       const verify = crypto.createVerify("RSA-SHA256");
       verify.update(this.getParamString(params as Record<string, string>));
       if (!verify.verify(formattedKey, String(sign), "base64")) {
         log.error("RSA Signature verification failed");
         throw new Error("Invalid RSA signature from callback");
       }
    } else {
       if (!config.key) throw new Error("MD5 Key missing in settings");
       const calculatedSign = this.signMD5(params as Record<string, string>, config.key);
       if (!safeEqual(calculatedSign.toLowerCase(), String(sign).toLowerCase())) {
         log.error("MD5 Signature verification failed");
         throw new Error("Invalid MD5 signature from callback");
       }
    }
    
    log.info("Signature verified successfully");

    const status = params.trade_status === "TRADE_SUCCESS" ? PaymentStatus.PAID : PaymentStatus.FAILED;

    return {
      orderNo: params.out_trade_no,
      status: status,
      transactionId: params.trade_no,
      raw: data
    };
  }
}
