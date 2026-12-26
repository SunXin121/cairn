import { clipDateTimeText } from "./clip-time";
export { clipDateTimeText } from "./clip-time";

export type ClipPlatform = "hacker-news" | "v2ex" | "xiaoyuzhou" | "boss" | "xueqiu" | "wechat" | "jike" | "sspai" | "juejin" | "douban" | "facebook" | "instagram" | "linkedin" | "threads" | "bluesky" | "substack-note";
export type PlatformTarget = { platform: ClipPlatform; id: string; url: string };
export type PublishedTime = { value: string; precision: "datetime" | "date" | "relative" };
export type PlatformClip = PlatformTarget & {
  title: string;
  markdown: string;
  author?: string;
  authorHeadline?: string;
  publishedAt?: PublishedTime;
  tags: string[];
  completeness: "complete" | "no-shownotes";
};
export type PlatformRead = { ok: true; clip: PlatformClip } | {
  ok: false;
  reason: "not-target" | "unreadable" | "changed" | "incomplete";
};
export type PlatformLabels = {
  score: string;
  externalLink: string;
  supplement: string;
  podcast: string;
  noShowNotes: string;
  relativeTime: string;
};

export const PLATFORM_MENUS = [
  { id: "save-hacker-news", title: "saveHackerNewsToEdgeEver", patterns: ["https://news.ycombinator.com/item?*"] },
  { id: "save-v2ex", title: "saveV2exToEdgeEver", patterns: ["https://www.v2ex.com/t/*", "https://v2ex.com/t/*"] },
  { id: "save-xiaoyuzhou", title: "saveXiaoyuzhouToEdgeEver", patterns: ["https://www.xiaoyuzhoufm.com/episode/*"] },
  { id: "save-boss", title: "saveBossToEdgeEver", patterns: ["https://www.zhipin.com/job_detail/*", "https://zhipin.com/job_detail/*"] },
  { id: "save-xueqiu", title: "saveXueqiuToEdgeEver", patterns: ["https://xueqiu.com/*", "https://www.xueqiu.com/*"] },
  { id: "save-wechat", title: "saveWechatToEdgeEver", patterns: ["https://mp.weixin.qq.com/s", "https://mp.weixin.qq.com/s?*", "https://mp.weixin.qq.com/s/*"] },
  { id: "save-jike", title: "saveJikeToEdgeEver", patterns: ["https://m.okjike.com/originalPosts/*", "https://m.okjike.com/topics/*", "https://web.okjike.com/*"] },
  { id: "save-sspai", title: "saveSspaiToEdgeEver", patterns: ["https://sspai.com/post/*", "https://www.sspai.com/post/*"] },
  { id: "save-juejin", title: "saveJuejinToEdgeEver", patterns: ["https://juejin.cn/post/*"] },
  { id: "save-douban", title: "saveDoubanToEdgeEver", patterns: ["https://book.douban.com/review/*", "https://movie.douban.com/review/*", "https://music.douban.com/review/*", "https://book.douban.com/comment/*", "https://movie.douban.com/comment/*", "https://music.douban.com/comment/*", "https://www.douban.com/note/*", "https://book.douban.com/subject/*/comments*", "https://movie.douban.com/subject/*/comments*", "https://music.douban.com/subject/*/comments*"] },
  { id: "save-facebook", title: "saveFacebookToEdgeEver", patterns: ["https://www.facebook.com/*", "https://facebook.com/*", "https://m.facebook.com/*"] },
  { id: "save-instagram", title: "saveInstagramToEdgeEver", patterns: ["https://www.instagram.com/*", "https://instagram.com/*"] },
  { id: "save-linkedin", title: "saveLinkedinToEdgeEver", patterns: ["https://www.linkedin.com/*", "https://linkedin.com/*"] },
  { id: "save-threads", title: "saveThreadsToEdgeEver", patterns: ["https://www.threads.com/*", "https://threads.com/*", "https://www.threads.net/*", "https://threads.net/*"] },
  { id: "save-bluesky", title: "saveBlueskyToEdgeEver", patterns: ["https://bsky.app/*"] },
  { id: "save-substack-note", title: "saveSubstackNoteToEdgeEver", patterns: ["https://substack.com/@*/note/*", "https://www.substack.com/@*/note/*"] },
] as const;

export const platformTarget = (pageUrl: string): PlatformTarget | null => {
  let url: URL;
  try { url = new URL(pageUrl); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (url.hostname === "news.ycombinator.com" && url.pathname === "/item") {
    const ids = url.searchParams.getAll("id");
    if (ids.length !== 1 || !/^[1-9]\d*$/.test(ids[0])) return null;
    return { platform: "hacker-news", id: ids[0], url: `https://news.ycombinator.com/item?id=${ids[0]}` };
  }
  if (url.hostname === "v2ex.com" || url.hostname === "www.v2ex.com") {
    const id = /^\/t\/([1-9]\d*)\/?$/.exec(url.pathname)?.[1];
    return id ? { platform: "v2ex", id, url: `https://www.v2ex.com/t/${id}` } : null;
  }
  if (url.hostname === "www.xiaoyuzhoufm.com") {
    const id = /^\/episode\/([a-f0-9]{24})\/?$/.exec(url.pathname)?.[1];
    return id ? { platform: "xiaoyuzhou", id, url: `https://www.xiaoyuzhoufm.com/episode/${id}` } : null;
  }
  if (url.hostname === "www.zhipin.com" || url.hostname === "zhipin.com") {
    const id = /^\/job_detail\/([a-zA-Z0-9_~-]+)\.html$/.exec(url.pathname)?.[1];
    return id ? { platform: "boss", id, url: `https://www.zhipin.com/job_detail/${id}.html` } : null;
  }
  if (url.hostname === "xueqiu.com" || url.hostname === "www.xueqiu.com") {
    const match = /^\/([1-9]\d*)\/([1-9]\d*)\/?$/.exec(url.pathname);
    return match ? { platform: "xueqiu", id: `${match[1]}/${match[2]}`, url: `https://xueqiu.com/${match[1]}/${match[2]}` } : null;
  }
  if (url.hostname === "mp.weixin.qq.com") {
    const shortId = /^\/s\/([a-zA-Z0-9_-]+)\/?$/.exec(url.pathname)?.[1];
    if (shortId) return { platform: "wechat", id: shortId, url: `https://mp.weixin.qq.com/s/${shortId}` };
    if (url.pathname === "/s") {
      const names = ["__biz", "mid", "idx"], values = names.map((name) => url.searchParams.get(name));
      if (names.some((name) => url.searchParams.getAll(name).length !== 1) || values.some((v) => !v)
        || !/^[1-9]\d*$/.test(values[1]!) || !/^[1-9]\d*$/.test(values[2]!)) return null;
      const canonical = new URL("https://mp.weixin.qq.com/s");
      names.forEach((name, i) => canonical.searchParams.set(name, values[i]!));
      const signatures = url.searchParams.getAll("sn");
      if (signatures.length > 1) return null;
      if (signatures[0]) canonical.searchParams.set("sn", signatures[0]);
      return { platform: "wechat", id: `${values[0]}/${values[1]}/${values[2]}`, url: canonical.href };
    }
  }
  if (url.hostname === "m.okjike.com" || url.hostname === "web.okjike.com") {
    const id = (url.hostname === "m.okjike.com" ? /^\/originalPosts\/([a-f0-9]{24})\/?$/ : /^\/originalPost\/([a-f0-9]{24})\/?$/).exec(url.pathname)?.[1]
      || (url.hostname === "web.okjike.com" ? /^\/u\/[^/]+\/post\/([a-f0-9]{24})\/?$/.exec(url.pathname)?.[1] : undefined);
    if (id) return { platform: "jike", id, url: `https://m.okjike.com/originalPosts/${id}` };
  }
  if (url.hostname === "sspai.com" || url.hostname === "www.sspai.com" || url.hostname === "juejin.cn") {
    const id = /^\/post\/([1-9]\d*)\/?$/.exec(url.pathname)?.[1];
    if (id) {
      const platform = url.hostname === "juejin.cn" ? "juejin" : "sspai";
      return { platform, id, url: `https://${platform === "juejin" ? "juejin.cn" : "sspai.com"}/post/${id}` };
    }
  }
  if (["book.douban.com", "movie.douban.com", "music.douban.com"].includes(url.hostname)) {
    const detail = /^\/(review|comment)\/([1-9]\d*)\/?$/.exec(url.pathname);
    if (detail) return { platform: "douban", id: `${url.hostname.split(".")[0]}/${detail[1]}/${detail[2]}`, url: `https://${url.hostname}/${detail[1]}/${detail[2]}/` };
  }
  if (url.hostname === "www.douban.com") {
    const note = /^\/note\/([1-9]\d*)\/?$/.exec(url.pathname)?.[1];
    if (note) return { platform: "douban", id: `note/${note}`, url: `https://www.douban.com/note/${note}/` };
  }
  if (url.hostname === "substack.com" || url.hostname === "www.substack.com") {
    const match = /^\/@([a-zA-Z0-9_-]+)\/note\/(c-[1-9]\d*)\/?$/.exec(url.pathname);
    if (match) return { platform: "substack-note", id: `${match[1].toLowerCase()}/${match[2]}`, url: `https://substack.com/@${match[1].toLowerCase()}/note/${match[2]}` };
  }
  if (url.hostname === "bsky.app") {
    const match = /^\/profile\/([a-zA-Z0-9.:%-]+)\/post\/([a-z2-7]{13})\/?$/.exec(url.pathname);
    if (match) return { platform: "bluesky", id: `${match[1]}/${match[2]}`, url: `https://bsky.app/profile/${match[1]}/post/${match[2]}` };
  }
  if (["threads.com", "www.threads.com", "threads.net", "www.threads.net"].includes(url.hostname)) {
    const match = /^\/@([a-zA-Z0-9._]+)\/post\/([a-zA-Z0-9_-]+)\/?$/.exec(url.pathname);
    if (match) return { platform: "threads", id: `${match[1].toLowerCase()}/${match[2]}`, url: `https://www.threads.com/@${match[1].toLowerCase()}/post/${match[2]}` };
  }
  if (["instagram.com", "www.instagram.com"].includes(url.hostname)) {
    const code = /^\/(?:[a-zA-Z0-9._]+\/)?(?:p|reel)\/([a-zA-Z0-9_-]+)\/?$/.exec(url.pathname)?.[1];
    if (code) return { platform: "instagram", id: code, url: `https://www.instagram.com/p/${code}/` };
  }
  if (["facebook.com", "www.facebook.com", "m.facebook.com"].includes(url.hostname)) {
    const match = /^\/([a-zA-Z0-9.]+)\/posts\/(?:[a-zA-Z0-9_-]+\/)?([1-9]\d*|pfbid[a-zA-Z0-9]+)\/?$/.exec(url.pathname);
    if (match) return { platform: "facebook", id: match[2], url: `https://www.facebook.com/${match[1]}/posts/${match[2]}` };
    if (["/permalink.php", "/story.php"].includes(url.pathname)) {
      const id = url.searchParams.get("story_fbid"), owner = url.searchParams.get("id");
      if (url.searchParams.getAll("story_fbid").length === 1 && url.searchParams.getAll("id").length === 1
        && id && owner && /^(?:[1-9]\d*|pfbid[a-zA-Z0-9]+)$/.test(id) && /^[1-9]\d*$/.test(owner)) {
        return { platform: "facebook", id, url: `https://www.facebook.com/${owner}/posts/${id}` };
      }
    }
  }
  if (["linkedin.com", "www.linkedin.com"].includes(url.hostname)) {
    const match = /^\/feed\/update\/urn:li:(activity|ugcPost|share):([1-9]\d*)\/?$/.exec(url.pathname)
      || /^\/posts\/[a-zA-Z0-9_-]+-(activity|ugcPost|share)-([1-9]\d*)-[a-zA-Z0-9_-]+\/?$/.exec(url.pathname);
    if (match) return { platform: "linkedin", id: match[1] === "activity" ? match[2] : `${match[1]}:${match[2]}`,
      url: `https://www.linkedin.com/feed/update/urn:li:${match[1]}:${match[2]}/` };
  }
  return null;
};

export const socialPlatform = (pageUrl: string): ClipPlatform | null => {
  let url: URL;
  try { url = new URL(pageUrl); } catch { return null; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  if (["www.facebook.com", "facebook.com", "m.facebook.com"].includes(url.hostname)) return "facebook";
  if (["www.instagram.com", "instagram.com"].includes(url.hostname)) return "instagram";
  if (["www.linkedin.com", "linkedin.com"].includes(url.hostname)) return "linkedin";
  if (["www.threads.com", "threads.com", "www.threads.net", "threads.net"].includes(url.hostname)) return "threads";
  if (url.hostname === "bsky.app") return "bluesky";
  if (url.hostname === "xueqiu.com" || url.hostname === "www.xueqiu.com") return "xueqiu";
  if (url.hostname === "web.okjike.com" || (url.hostname === "m.okjike.com" && /^\/topics\/[a-f0-9]{24}\/?$/.test(url.pathname))) return "jike";
  if (["book.douban.com", "movie.douban.com", "music.douban.com"].includes(url.hostname) && /^\/subject\/[1-9]\d*\/comments\/?$/.test(url.pathname)) return "douban";
  return null;
};

/** The Web site redirects signed-out post/feed requests to this login URL. */
export const jikeLoginPost = (pageUrl: string): boolean => {
  try {
    const url = new URL(pageUrl);
    if (url.origin !== "https://web.okjike.com" || url.pathname !== "/login" || url.searchParams.getAll("redirectURL").length !== 1) return false;
    const redirect = new URL(url.searchParams.get("redirectURL")!, url.origin);
    return redirect.origin === url.origin && (platformTarget(redirect.href)?.platform === "jike" || socialPlatform(redirect.href) === "jike");
  } catch { return false; }
};

export const markdownText = (value: string) => value.replace(/[\r\n]+/g, " ").replace(/([\\`*_{}[\]<>])/g, "\\$1");
export const markdownUrl = (value: string) => value.replace(/[\\ ()<>]/g, (char) => encodeURIComponent(char).replace("(", "%28").replace(")", "%29"));

export const safePlatformUrl = (value: string, base: string, mailto = false) => {
  if (!value.trim()) return "";
  try {
    const url = new URL(value, base);
    return (url.protocol === "http:" || url.protocol === "https:" || (mailto && url.protocol === "mailto:"))
      && !url.username && !url.password ? url.href : "";
  } catch { return ""; }
};

export const publishedTimeText = (time: PublishedTime, relativeLabel: string) =>
  time.precision === "relative" ? `${time.value} (${relativeLabel})`
    : time.precision === "datetime" ? clipDateTimeText(time.value) : time.value;

export const isPlatformClip = (value: unknown, expected: PlatformTarget): value is PlatformClip => {
  if (!value || typeof value !== "object") return false;
  const clip = value as Partial<PlatformClip>;
  const time = clip.publishedAt;
  return clip.platform === expected.platform && clip.id === expected.id && clip.url === expected.url
    && typeof clip.title === "string" && !!clip.title.trim() && clip.title.length <= 10_000
    && typeof clip.markdown === "string" && !!clip.markdown.trim() && clip.markdown.length <= 2_000_000
    && (clip.author === undefined || typeof clip.author === "string")
    && (clip.authorHeadline === undefined || typeof clip.authorHeadline === "string")
    && (!time || (typeof time.value === "string" && ["datetime", "date", "relative"].includes(time.precision)))
    && Array.isArray(clip.tags) && clip.tags[0] === "web-clip" && clip.tags[1] === expected.platform
    && (expected.platform === "xueqiu"
      ? clip.tags.length >= 3 && clip.tags.length <= 24 && clip.tags[2] === "投资"
        && clip.tags.slice(3).every((tag) => typeof tag === "string" && /^(?:[A-Z][A-Z0-9.-]*|\d{5})$/.test(tag))
        && new Set(clip.tags).size === clip.tags.length
      : clip.tags.length === 2)
    && (clip.completeness === "complete" || (clip.platform === "xiaoyuzhou" && clip.completeness === "no-shownotes"));
};
