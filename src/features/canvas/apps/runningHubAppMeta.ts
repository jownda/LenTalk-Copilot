import { requestProviderJson } from "@/commands/ai";

/**
 * 从平台应用详情页取**标题与封面**。
 *
 * 平台没有公开的元信息接口，但详情页是服务端渲染的：`<title>` 里就是应用名，
 * 封面是页面里第一张 `rh-images.xiaoyaoyou.com` 的图。只读 HTML，不发任何凭据。
 *
 * 桌面端走 Rust 的 HTTP（不受跨域限制）；浏览器预览里会因为 CORS 失败 ——
 * 那种情况返回空对象，让调用方退回「标题用 ID、封面留渐变」，不阻断导入。
 */
export async function fetchRunningHubAppMeta(
  appId: string,
): Promise<{ title?: string; cover?: string }> {
  const id = appId.trim();
  if (!/^\d{6,}$/.test(id)) return {};

  try {
    const response = await requestProviderJson(`https://www.runninghub.cn/ai-detail/${id}`, {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
        "Accept-Language": "zh-CN,zh;q=0.9",
      },
    });
    if (!response.ok) return {};
    const html = await response.text();
    if (!html) return {};

    // `视频动作迁移|转白膜… - RunningHub AI Apps` → 只要第一段。
    const rawTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "";
    const title = rawTitle
      .split(" - RunningHub")[0]
      .split(/[|｜]/)[0]
      .replace(/\s+/g, " ")
      .trim();

    /**
     * 封面：页面里第一张「像作品图」的图。
     *
     * 不能写死 `rh-images` 域名 —— 有的应用封面挂在别的 bucket / CDN 上。
     * 排除站点自身的资源（`_nuxt/`、logo、og-share、空状态图、头像），剩下的第一张
     * 扩展名像图片的就是封面。
     */
    const imageSources = [...html.matchAll(/<img[^>]+src="(https?:\/\/[^"]+)"/gi)]
      .map((match) => match[1].replace(/&amp;/g, "&"))
      .filter((url) => {
        if (/\/(_nuxt|assets\/images)\//i.test(url)) return false;
        if (/logo|og-share|empty|avatar|favicon/i.test(url)) return false;
        if (/\.(png|jpe?g|gif|webp)(\?|$)/i.test(url)) return true;
        // 有的应用没上传封面，平台拿**示例视频的首帧**当封面 —— 这类地址是
        // `xxx.mp4?ci-process=snapshot&format=jpg`，扩展名是 mp4 但返回的是图。
        return /(ci-process=snapshot|imageMogr2\/format\/(jpg|jpeg|png|webp))/i.test(url);
      });
    const cover = imageSources[0];

    return {
      ...(title ? { title } : {}),
      ...(cover ? { cover } : {}),
    };
  } catch {
    return {};
  }
}
