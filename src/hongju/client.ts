/** 红剧（红果短剧）前端桥接：所有请求统一经 Tauri 命令 `hongju_api` 转发到本地红果服务。 */
import { invoke } from "@tauri-apps/api/core";

export interface HongjuSeries {
  id: string;
  title: string;
  cover: string;
  description: string;
  badge: string;
  tags: string;
}

export interface HongjuEpisode {
  id: string;
  index: number;
  title: string;
}

export interface HongjuPage {
  items: HongjuSeries[];
  hasMore: boolean;
  page?: number;
  exhausted?: boolean;
}

export interface HongjuDetail {
  series: HongjuSeries;
  episodes: HongjuEpisode[];
}

export interface HongjuProfile {
  id: string;
  nickname: string;
}

export type HongjuAccount =
  | { signedIn: false; expired?: boolean; warning?: string }
  | { signedIn: true; profile?: HongjuProfile; warning?: string };

export interface HongjuFavorite extends HongjuSeries {
  collectedAt: number;
}

/** 时间轴弹幕（红果弹幕接口，只读）。timeMS 为相对本集开头的毫秒时间。 */
export interface HongjuDanmakuItem {
  id: string;
  text: string;
  timeMS: number;
}

export interface HongjuDanmakuPage {
  items: HongjuDanmakuItem[];
  startMS: number;
  nextMS: number;
  nextCursor: string;
  hasMore: boolean;
  rawCount?: number;
}

/** 相关剧集（同系列不同季 / 同 IP 等）。upcoming 为待上线作品，不可播放。 */
export interface HongjuRelated extends HongjuSeries {
  season: string;
  label: string;
  upcoming: boolean;
  seasonIndex: number;
}

interface Envelope<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

function describe(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object" && "message" in error) {
    const text = String((error as { message?: unknown }).message ?? "");
    if (text) return text;
  }
  return "红剧服务暂时不可用";
}

async function call<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  let envelope: Envelope<T>;
  try {
    envelope = await invoke<Envelope<T>>("hongju_api", { action, payload });
  } catch (error) {
    throw new Error(describe(error));
  }
  if (!envelope || envelope.ok !== true) throw new Error(envelope?.error || "红剧服务返回异常");
  return envelope.data as T;
}

export const hongjuHome = (page = 1) => call<HongjuPage>("home", { page });
/** 分类找剧：real=真人剧 / comic=漫剧 / ai=AI 剧 / mix=三类混合打乱。 */
export const hongjuDiscover = (category: "real" | "comic" | "ai" | "mix", page = 1) =>
  call<HongjuPage>("discover", { category, page });
export const hongjuSearch = (q: string, page = 1) => call<HongjuPage>("search", { q, page });
/** 随心看推荐流（与短剧吖「推荐 · 随心看」同源）：reset=false 沿上次游标续刷，true 换一批重新开始。 */
export const hongjuFeed = (page = 1, reset = false) => call<HongjuPage>("feed", { page, reset });
/** 记录随心看已展示的作品，后续推荐会过滤掉已看过的。 */
export const hongjuFeedSeen = (id: string) => call<{ seen: boolean }>("feedSeen", { id });
export const hongjuDetail = (id: string) => call<HongjuDetail>("detail", { id });
export const hongjuRelated = (id: string, title = "") =>
  call<{ items: HongjuRelated[] }>("related", { id, title });
export const hongjuPlay = (episode: string) => call<{ total: number; quality: string }>("play", { episode });
/** 预取：解析片源并把开头数据预热进内存，用于随心看预加载下一部。 */
export const hongjuPrefetch = (episode: string) => call<{ total: number; quality: string }>("prefetch", { episode });
export const hongjuAccount = () => call<HongjuAccount>("account");
/** 拉取时间轴弹幕：start / duration 单位为毫秒，按 nextMS + nextCursor 继续向后翻页。 */
export const hongjuDanmaku = (series: string, episode: string, start: number, duration: number, cursor = "") =>
  call<HongjuDanmakuPage>("danmaku", { series, episode, start, duration, cursor });
export const hongjuLogout = () => call<{ signedIn: false }>("logout");
export const hongjuFavorites = () => call<{ items: HongjuFavorite[] }>("favorites");
export const hongjuFavoriteAdd = (series: HongjuSeries, add: boolean) =>
  call<{ items: HongjuFavorite[] }>("favoriteAdd", { id: series.id, add, series });
export const hongjuLoginQr = () => call<{ image: string; expiresIn: number }>("loginQr");
export const hongjuLoginQrPoll = () =>
  call<{ state: "pending" } | { state: "confirmed"; signedIn: true; profile?: HongjuProfile }>("loginQrPoll");
export const hongjuLoginSend = (mobile: string) =>
  call<{ mobile: string; retrySeconds: number }>("loginSend", { mobile });
export const hongjuLoginVerify = (code: string) =>
  call<{ signedIn: true; profile?: HongjuProfile }>("loginVerify", { code });

let videoBasePromise: Promise<string> | null = null;
/** 本地视频中继前缀，拼接剧集编号即可作为 <video> 的 src（支持 Range）。 */
export function hongjuVideoBase(refresh = false): Promise<string> {
  if (!videoBasePromise || refresh) {
    videoBasePromise = invoke<string>("hongju_video_base").catch((error) => {
      videoBasePromise = null;
      throw new Error(describe(error));
    });
  }
  return videoBasePromise;
}

/** 把剧集的封面地址规整成可直接给 <img> 用的形式。 */
export function coverSrc(cover: string): string {
  const value = (cover || "").trim();
  if (!value) return "";
  if (value.startsWith("//")) return `https:${value}`;
  return value;
}
