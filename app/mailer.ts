import { maskEmail } from "./email-code-core.js";
import { configValue } from "./runtime-env";
import { fetchWithTimeout, readResponseTextWithLimit } from "./request-limits";

// Cloudflare Workers 运行时没有 TCP，因此通过 Resend HTTP API 发信。
// 没有配置发信通道时必须明确失败，不能把终端输出伪装成已发送。

export function mailerStatus() {
  const apiKey = configValue("RESEND_API_KEY");
  const from = configValue("MAIL_FROM");
  return {
    configured: Boolean(apiKey && from),
    from,
  };
}

export type MailResult = { ok: boolean; error?: string };

export async function sendMail(input: {
  to: string;
  subject: string;
  text: string;
  html?: string;
}): Promise<MailResult> {
  const apiKey = configValue("RESEND_API_KEY");
  const from = configValue("MAIL_FROM");
  if (!apiKey || !from) {
    console.error(`[邮件未配置] 无法向 ${maskEmail(input.to)} 发送邮件`);
    return { ok: false, error: "邮件服务未配置，暂时无法发送验证码" };
  }
  try {
    const response = await fetchWithTimeout("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        from,
        to: [input.to],
        subject: input.subject,
        text: input.text,
        ...(input.html ? { html: input.html } : {}),
      }),
    });
    const responseText = await readResponseTextWithLimit(response, 32 * 1024);
    if (!response.ok) {
      // Never put provider response bodies in logs: they may contain recipient
      // addresses or other request details. Status alone is enough to diagnose
      // configuration, throttling and provider outages.
      console.error(`[邮件发送失败] Resend HTTP ${response.status}`);
      const domainPending =
        response.status === 403 &&
        /domain is not verified|verify your domain/i.test(responseText);
      return {
        ok: false,
        error: domainPending
          ? "发件域名正在验证中，请稍后再试"
          : response.status === 401
            ? "邮件服务密钥无效，请检查 RESEND_API_KEY"
            : response.status === 403
              ? "邮件服务暂无发送权限，请检查 Resend 配置"
              : response.status === 422
                ? "发件地址或收件地址未通过 Resend 校验，请检查 MAIL_FROM 和域名验证"
                : response.status === 429
                  ? "邮件发送过于频繁，请稍后再试"
                  : response.status >= 500
                    ? "邮件服务暂时不可用，请稍后重试"
              : "邮件发送失败，请稍后再试",
      };
    }
    return { ok: true };
  } catch (error) {
    const timeout =
      error instanceof Error && /超时|timeout|aborted/i.test(error.message);
    console.error(`[邮件发送异常] ${timeout ? "timeout" : "network/error"}`);
    return {
      ok: false,
      error: timeout ? "连接邮件服务超时，请稍后重试" : "邮件服务连接失败，请检查 NAS 出站网络",
    };
  }
}

const PURPOSE_TITLE: Record<string, string> = {
  register: "注册验证",
  bind: "绑定邮箱",
  reset: "重置密码",
};

export function verificationMail(code: string, purpose: string) {
  const title = PURPOSE_TITLE[purpose] ?? "身份验证";
  return {
    subject: `Neo Ledger ${title}验证码：${code}`,
    text: [
      `你正在进行 Neo Ledger ${title}，验证码是：`,
      "",
      code,
      "",
      "验证码 10 分钟内有效，请勿转发给他人。",
      "如果这不是你本人的操作，忽略这封邮件即可，你的账号是安全的。",
    ].join("\n"),
    html: [
      '<div style="font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',sans-serif;max-width:460px;margin:0 auto;padding:28px;color:#302d28">',
      `<p style="margin:0 0 6px;font-size:12px;letter-spacing:.12em;color:#876a55">NEO LEDGER</p>`,
      `<h1 style="margin:0 0 18px;font:600 22px Georgia,serif">${title}</h1>`,
      `<p style="margin:0 0 18px;font-size:14px;line-height:1.7">你正在进行 Neo Ledger ${title}，验证码是：</p>`,
      `<p style="margin:0 0 18px;font:700 30px/1 ui-monospace,monospace;letter-spacing:8px;color:#2f4437">${code}</p>`,
      '<p style="margin:0;font-size:12px;line-height:1.8;color:#7b746a">验证码 10 分钟内有效，请勿转发给他人。<br>如果这不是你本人的操作，忽略这封邮件即可。</p>',
      "</div>",
    ].join(""),
  };
}
