import ipaddr from "ipaddr.js";
export type Message = { id: string; step: number };
export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  DOWNLOAD_QUEUE: Queue<Message>;
  SIGN_SECRET: string;
  ADMIN_PASSWORD?: string;
  AUTH_MODE?: "open" | "password";
  CUSTOM_DOMAIN: string;
  SOURCE_HOSTS: string;
  MAX_FILE_SIZE: string;
  MAX_STORAGE: string;
  MAX_TASKS: string;
  MAX_RETRIES: string;
  CHUNK_SIZE: string;
  FILE_TTL: string;
  LINK_TTL: string;
}
export interface Job extends Message {
  url: string;
  name: string;
  custom: number;
  state: string;
  created: number;
  updated: number;
  started: number;
  finished: number;
  expires: number;
  size: number;
  reserved: number;
  done: number;
  mime: string;
  etag: string;
  chunk: number;
  upload: string;
  parts: string;
  attempts: number;
  lease: number;
  owner: string;
  error: string;
  nonce: string;
  linkEnd: number;
  ttl: number;
  dirty: number;
}
export const now = () => Math.floor(Date.now() / 1000);
export const sql = (e: Env, q: string, ...a: unknown[]) =>
  e.DB.prepare(q).bind(...a);
export const job = (e: Env, id: string) =>
  sql(e, "SELECT * FROM jobs WHERE id=?", id).first<Job>();
export const options = [600, 1800, 3600, 10800, 21600, 43200];
export class Invalid extends Error {}
export function check(test: unknown, reason: string): asserts test {
  if (!test) throw new Invalid(reason);
}
export function filename(s: string) {
  return (
    [
      ...s
        .toWellFormed()
        .normalize()
        .replace(/[\p{C}\\/:*?"<>|]/gu, "_")
        .trim()
        .replace(/^\.+/, "")
        .trim(),
    ]
      .slice(0, 150)
      .join("") || "文件"
  );
}
function decode(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
export function detect(url: string, cd = "") {
  const ext = cd.match(/filename\*\s*=\s*UTF-8'[^']*'([^;]+)/i);
  const simple = cd.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i);
  return filename(
    ext
      ? decode(ext[1])
      : simple?.[1] ||
          simple?.[2] ||
          decode(new URL(url).pathname.split("/").pop()!),
  );
}
export function target(raw: string, e: Env) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Invalid("链接格式错误");
  }
  const h = u.hostname;
  check(
    raw.length <= 4096 &&
      ["http:", "https:"].includes(u.protocol) &&
      !u.port &&
      !u.username &&
      !u.password,
    "仅支持标准端口的 HTTP/HTTPS 直链",
  );
  check(
    /^[a-z0-9.-]+\.[a-z]{2,63}$/.test(h) &&
      !/(^|\.)(localhost|local|internal|test|home|lan|arpa|invalid|onion)$/.test(
        h,
      ) &&
      h !== e.CUSTOM_DOMAIN &&
      !ipaddr.isValid(h),
    "禁止访问 IP 或内部地址",
  );
  const hosts = e.SOURCE_HOSTS?.toLowerCase()
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  check(!hosts?.length || hosts.includes(h), "来源不在白名单内");
  u.hash = "";
  return u;
}
export function publicIP(s: string) {
  const ip = ipaddr.parse(s);
  return (
    ip.range() === "unicast" &&
    (ip.kind() === "ipv4"
      ? !/^168\.63\.129\.16$/.test(s)
      : /^[23]/.test(ip.toNormalizedString()))
  );
}
async function resolve(h: string, signal: AbortSignal) {
  const results = await Promise.all(
    ["A", "AAAA"].map(async (type) => {
      const res = await fetch(
        "https://cloudflare-dns.com/dns-query?name=" +
          encodeURIComponent(h) +
          "&type=" +
          type,
        {
          headers: { accept: "application/dns-json" },
          redirect: "manual",
          signal,
        },
      );
      if (!res.ok) throw Error();
      const d = await res.json<{
        Status: number;
        Answer?: { type: number; data: string }[];
      }>();
      if (d.Status !== 0) throw Error();
      return (
        d.Answer?.filter((x) => x.type === 1 || x.type === 28).map(
          (x) => x.data,
        ) || []
      );
    }),
  );
  check(
    results.flat().length && results.flat().every(publicIP),
    "禁止非公网解析结果",
  );
}
export async function source(
  e: Env,
  url: string,
  start: number,
  end: number,
  tag?: string,
) {
  const signal = AbortSignal.timeout(600000);
  for (let i = 0; i <= 5; i++) {
    const u = target(url, e);
    await resolve(u.hostname, signal);
    const headers = new Headers({
      "Accept-Encoding": "identity",
      Range: "bytes=" + start + "-" + end,
    });
    if (tag) headers.set("If-Match", tag);
    const res = await fetch(u.href, {
      headers,
      redirect: "manual",
      signal,
      cache: "no-store",
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      await res.body?.cancel();
      const loc = res.headers.get("location");
      check(loc, "重定向缺少地址");
      url = new URL(loc, u).href;
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      await res.body?.cancel();
      throw Error();
    }
    check([200, 206].includes(res.status), "源站响应异常 HTTP " + res.status);
    check(
      ["identity", null].includes(res.headers.get("content-encoding")),
      "不支持压缩传输，请更换源站",
    );
    return res;
  }
  throw new Invalid("重定向次数超过限制");
}
export function sizeOf(e: Env, res: Response) {
  const len = res.headers.get("content-length");
  check(len && /^\d+$/.test(len), "缺少可靠的文件长度");
  const range = res.headers.get("content-range")?.match(/^bytes 0-0\/(\d+)$/);
  if (res.status === 206) check(range && +len === 1, "源站分片范围错误");
  else check(!res.headers.has("content-range"), "源站返回了不完整的文件");
  const size = res.status === 206 ? Number(range?.[1]) : +len;
  check(
    Number.isSafeInteger(size) &&
      size > 0 &&
      size <= Math.min(+e.MAX_FILE_SIZE, 5e9),
    "文件为空或超过大小限制",
  );
  return size;
}
const encoder = new TextEncoder();
const hex = (buf: ArrayBuffer) =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
export async function hash(s: string) {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(s)));
}
export async function mac(e: Env, s: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(e.SIGN_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode(s)));
}
export async function signed(e: Env, j: Job) {
  const path = "/d/" + j.id + "/" + encodeURIComponent(j.name);
  return (
    "https://" +
    e.CUSTOM_DOMAIN +
    path +
    "?expires=" +
    j.linkEnd +
    "&signature=" +
    (await mac(
      e,
      JSON.stringify([e.CUSTOM_DOMAIN, j.id, j.name, j.linkEnd, j.nonce]),
    ))
  );
}
export function range(raw: string, size: number) {
  const m = raw.match(/^bytes=(\d*)-(\d*)$/);
  if (!m || !(m[1] || m[2])) return;
  const offset = m[1] ? +m[1] : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(+m[2], size - 1) : size - 1;
  if (offset <= end) return { offset, length: end - offset + 1 };
}
