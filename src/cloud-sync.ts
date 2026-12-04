import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import type { Board, CloudDocBinding } from "./storage.js";

export interface CustomProviderConfig {
  label?: string;
  bin?: string;
  createCmd?: string;
  updateCmd?: string;
}

export interface SyncProvidersFile {
  defaultProvider?: string;
  providers?: Record<string, CustomProviderConfig>;
}

export interface CloudProviderInfo {
  id: string;
  label: string;
  kind: "builtin" | "custom";
  available: boolean;
  hint?: string;
}

export interface CloudSyncResult {
  ok: boolean;
  provider: string;
  docId?: string;
  docUrl?: string;
  message: string;
}

function getAugmentedEnv(): NodeJS.ProcessEnv {
  const extraPaths = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(os.homedir(), ".local", "bin"),
    path.join(os.homedir(), ".npm-global", "bin"),
  ];
  const current = process.env.PATH || "";
  const parts = current.split(path.delimiter).filter(Boolean);
  for (const p of extraPaths) {
    if (!parts.includes(p)) parts.push(p);
  }
  return { ...process.env, PATH: parts.join(path.delimiter) };
}

function findBinary(binName: string): string | null {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(cmd, [binName], {
      env: getAugmentedEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    }).trim();
    const firstLine = out.split(/\r?\n/)[0]?.trim();
    return firstLine || null;
  } catch {
    return null;
  }
}

export function providersConfigPath(dataDir: string): string {
  return path.join(dataDir, ".sync-providers.json");
}

export function loadProvidersConfig(dataDir: string): SyncProvidersFile {
  try {
    const cfgPath = providersConfigPath(dataDir);
    if (!fs.existsSync(cfgPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function ensureSampleProvidersConfig(dataDir: string): string {
  const cfgPath = providersConfigPath(dataDir);
  if (!fs.existsSync(cfgPath)) {
    const sample: SyncProvidersFile = {
      defaultProvider: "lark-doc",
      providers: {
        "custom-example": {
          label: "Custom CLI Example (disabled until bin exists)",
          bin: "my-doc-cli",
          createCmd: "my-doc-cli create --title {{title}} --file {{file}}",
          updateCmd: "my-doc-cli update --id {{docId}} --file {{file}}",
        },
      },
    };
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(sample, null, 2) + "\n", "utf8");
  }
  return cfgPath;
}

export function listCloudProviders(dataDir: string): CloudProviderInfo[] {
  const providers: CloudProviderInfo[] = [];
  const larkBin = findBinary("lark-cli");
  providers.push({
    id: "lark-doc",
    label: "飞书云文档 (lark-cli)",
    kind: "builtin",
    available: Boolean(larkBin),
    hint: larkBin ? `已检测到 ${larkBin}` : "未检测到 lark-cli（安装并执行 lark-cli auth login 后即可使用）",
  });

  const cfg = loadProvidersConfig(dataDir);
  for (const [id, spec] of Object.entries(cfg.providers || {})) {
    if (!spec || typeof spec !== "object" || id === "lark-doc") continue;
    const binOk = spec.bin ? Boolean(findBinary(spec.bin)) : Boolean(spec.createCmd || spec.updateCmd);
    providers.push({
      id,
      label: spec.label || id,
      kind: "custom",
      available: binOk,
      hint: spec.bin
        ? binOk
          ? `已检测到 ${spec.bin}`
          : `未检测到命令 ${spec.bin}`
        : "自定义命令模板",
    });
  }

  return providers;
}

function shellQuote(val: string): string {
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

function parseJsonLoose(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function extractUrl(text: string): string | undefined {
  const m = text.match(/https?:\/\/[^\s"'<>)]+/i);
  return m ? m[0].replace(/[.,;!?]+$/, "") : undefined;
}

interface CloudSyncPayload {
  id: string;
  title: string;
  content: string;
  existingDoc?: string;
  prevDocId?: string;
  prevDocUrl?: string;
}

function syncWithLarkDoc(payload: CloudSyncPayload): CloudSyncResult {
  const larkBin = findBinary("lark-cli");
  if (!larkBin) {
    return {
      ok: false,
      provider: "lark-doc",
      message: "未在本机 PATH 中检测到 lark-cli。请先安装并登录 lark-cli，或在 .sync-providers.json 中配置其他同步器。",
    };
  }

  const existingDoc = payload.existingDoc?.trim();
  const markdownBody = payload.content.trim() || `# ${payload.title}`;
  const env = getAugmentedEnv();

  try {
    if (existingDoc) {
      const stdout = execFileSync(
        larkBin,
        [
          "docs",
          "+update",
          "--as",
          "user",
          "--doc",
          existingDoc,
          "--command",
          "overwrite",
          "--doc-format",
          "markdown",
          "--content",
          markdownBody,
        ],
        { env, encoding: "utf8", timeout: 45000, maxBuffer: 10 * 1024 * 1024 }
      );
      const parsed = parseJsonLoose(stdout);
      const docObj = (parsed?.data as Record<string, unknown> | undefined)?.document as
        | Record<string, unknown>
        | undefined;
      const docId =
        (typeof docObj?.document_id === "string" && docObj.document_id) ||
        payload.prevDocId ||
        existingDoc;
      const docUrl =
        (typeof docObj?.url === "string" && docObj.url) ||
        payload.prevDocUrl ||
        (/^https?:\/\//i.test(existingDoc) ? existingDoc : extractUrl(stdout));

      return {
        ok: true,
        provider: "lark-doc",
        docId,
        docUrl,
        message: `已同步更新到飞书云文档${docUrl ? `：${docUrl}` : ""}`,
      };
    } else {
      const stdout = execFileSync(
        larkBin,
        [
          "docs",
          "+create",
          "--as",
          "user",
          "--doc-format",
          "markdown",
          "--title",
          payload.title,
          "--content",
          markdownBody,
        ],
        { env, encoding: "utf8", timeout: 45000, maxBuffer: 10 * 1024 * 1024 }
      );
      const parsed = parseJsonLoose(stdout);
      const docObj = (parsed?.data as Record<string, unknown> | undefined)?.document as
        | Record<string, unknown>
        | undefined;
      const docId = typeof docObj?.document_id === "string" ? docObj.document_id : undefined;
      const docUrl = (typeof docObj?.url === "string" && docObj.url) || extractUrl(stdout);

      if (!docId && !docUrl) {
        return {
          ok: false,
          provider: "lark-doc",
          message: `lark-cli 执行完成但未返回文档链接，原始输出：${stdout.slice(0, 300)}`,
        };
      }

      return {
        ok: true,
        provider: "lark-doc",
        docId,
        docUrl,
        message: `已创建并同步飞书云文档${docUrl ? `：${docUrl}` : ""}`,
      };
    }
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || "未知错误").toString().trim().slice(0, 400);
    return {
      ok: false,
      provider: "lark-doc",
      message: `飞书云文档同步失败：${detail}`,
    };
  }
}

function syncWithCustomProvider(
  providerId: string,
  spec: CustomProviderConfig,
  payload: CloudSyncPayload
): CloudSyncResult {
  const existingDocId = payload.existingDoc?.trim() || "";
  const template = existingDocId && spec.updateCmd ? spec.updateCmd : spec.createCmd || spec.updateCmd;
  if (!template) {
    return {
      ok: false,
      provider: providerId,
      message: `同步器「${providerId}」未配置 createCmd / updateCmd。`,
    };
  }

  const tmpFile = path.join(os.tmpdir(), `pinboard-sync-${payload.id}-${Date.now()}.md`);
  fs.writeFileSync(tmpFile, payload.content, "utf8");

  try {
    const placeholders: Record<string, string> = {
      title: payload.title,
      file: tmpFile,
      docId: existingDocId,
      docUrl: payload.prevDocUrl || existingDocId,
      boardId: payload.id,
    };
    const cmd = template.replace(
      /\{\{(title|file|docId|docUrl|boardId)\}\}/g,
      (_match, key: string) => shellQuote(placeholders[key] ?? "")
    );

    const stdout = execSync(cmd, {
      env: getAugmentedEnv(),
      encoding: "utf8",
      timeout: 45000,
      maxBuffer: 10 * 1024 * 1024,
    });

    const parsed = parseJsonLoose(stdout);
    const docUrl =
      (typeof parsed?.docUrl === "string" && parsed.docUrl) ||
      (typeof parsed?.url === "string" && parsed.url) ||
      extractUrl(stdout) ||
      payload.prevDocUrl;
    const docId =
      (typeof parsed?.docId === "string" && parsed.docId) ||
      (typeof parsed?.document_id === "string" && parsed.document_id) ||
      (typeof parsed?.id === "string" && parsed.id) ||
      existingDocId ||
      docUrl;

    return {
      ok: true,
      provider: providerId,
      docId,
      docUrl,
      message: `已通过「${spec.label || providerId}」同步云文档${docUrl ? `：${docUrl}` : ""}`,
    };
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message?: string };
    const detail = (e.stderr || e.stdout || e.message || "未知错误").toString().trim().slice(0, 400);
    return {
      ok: false,
      provider: providerId,
      message: `同步器「${spec.label || providerId}」执行失败：${detail}`,
    };
  } finally {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  }
}

export function syncBoardToCloud(
  dataDir: string,
  board: Board,
  opts: {
    provider?: string;
    docUrlOrId?: string;
    mode?: "board" | "topic";
    customTitle?: string;
    customContent?: string;
  } = {}
): CloudSyncResult {
  const cfg = loadProvidersConfig(dataDir);
  const providers = listCloudProviders(dataDir);
  const isTopic = opts.mode === "topic";
  const chosenId =
    opts.provider?.trim() ||
    (!isTopic ? board.cloudDoc?.provider : undefined) ||
    cfg.defaultProvider ||
    providers.find((p) => p.available)?.id ||
    "lark-doc";

  const payload: CloudSyncPayload = {
    id: board.id,
    title: opts.customTitle?.trim() || board.title,
    content: opts.customContent?.trim() || board.content,
    existingDoc: isTopic
      ? opts.docUrlOrId?.trim() || undefined
      : opts.docUrlOrId?.trim() || board.cloudDoc?.docUrl || board.cloudDoc?.docId,
    prevDocId: isTopic ? undefined : board.cloudDoc?.docId,
    prevDocUrl: isTopic ? undefined : board.cloudDoc?.docUrl,
  };

  if (chosenId === "lark-doc") {
    return syncWithLarkDoc(payload);
  }

  const customSpec = cfg.providers?.[chosenId];
  if (!customSpec) {
    return {
      ok: false,
      provider: chosenId,
      message: `未找到同步器「${chosenId}」，请检查 ${providersConfigPath(dataDir)}。`,
    };
  }

  return syncWithCustomProvider(chosenId, customSpec, payload);
}

export function makeCloudDocBinding(res: CloudSyncResult, prev?: CloudDocBinding): CloudDocBinding {
  return {
    provider: res.provider,
    ...(res.docId || prev?.docId ? { docId: res.docId || prev?.docId } : {}),
    ...(res.docUrl || prev?.docUrl ? { docUrl: res.docUrl || prev?.docUrl } : {}),
    lastSyncedAt: new Date().toISOString(),
  };
}
