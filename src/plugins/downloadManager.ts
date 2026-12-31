import { invoke } from "@tauri-apps/api/core";

/** 桌面端下载任务（与 Rust downloads.rs 的 TaskView 对齐） */
export type DlTask = {
  id: string;
  title: string;
  filename: string;
  dir: string;
  path: string;
  state: "downloading" | "paused" | "converting" | "done" | "error" | "cancelled" | "removed";
  received: number;
  total: number;
  segmentsDone: number;
  segmentsTotal: number;
  format: string;
  error: string;
  note: string;
};

const DIR_KEY = "hgw_download_dir";

export function getSavedDownloadDir(): string {
  try { return localStorage.getItem(DIR_KEY) || ""; } catch { return ""; }
}
export function saveDownloadDir(dir: string) {
  try {
    if (dir) localStorage.setItem(DIR_KEY, dir);
    else localStorage.removeItem(DIR_KEY);
  } catch { /* ignore */ }
}

export async function defaultDownloadDir(): Promise<string> {
  try { return (await invoke<string>("download_default_dir")) || ""; } catch { return ""; }
}

/** 弹出系统文件夹选择框；返回选中的目录（已保存为后续下载目录），取消则返回空串。 */
export async function pickDownloadDir(current?: string): Promise<string> {
  try {
    const picked = await invoke<string | null>("download_pick_dir", {
      defaultDir: current || getSavedDownloadDir() || null,
    });
    if (picked && picked.trim()) {
      saveDownloadDir(picked);
      // 同步给下载面板
      window.dispatchEvent(new CustomEvent("hgw-download-dir", { detail: picked }));
      return picked;
    }
  } catch (e) {
    console.warn("pickDownloadDir failed", e);
  }
  return "";
}

/** 启动一个受管下载任务（可暂停/续传/看进度）。 */
export async function startManagedDownload(
  url: string, filename: string, headers: Record<string, string> = {}, title?: string,
): Promise<DlTask> {
  const dir = getSavedDownloadDir();
  const task = await invoke<DlTask>("download_start", {
    url, filename: filename || "视频", headers: JSON.stringify(headers || {}),
    dir: dir || null, title: title || filename || "视频",
  });
  window.dispatchEvent(new CustomEvent("hgw-download-open", { detail: task }));
  return task;
}

export const listDownloads = () => invoke<DlTask[]>("download_tasks");
export const pauseDownload = (id: string) => invoke<DlTask>("download_pause", { id });
export const resumeDownload = (id: string) => invoke<DlTask>("download_resume", { id });
export const cancelDownload = (id: string) => invoke<void>("download_cancel", { id });
export const removeDownload = (id: string) => invoke<void>("download_remove", { id });
export const clearFinishedDownloads = () => invoke<void>("download_clear_done");
export const revealDownload = (path: string) => invoke<void>("download_reveal", { path });

export function fmtBytes(n: number): string {
  if (!n || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}
