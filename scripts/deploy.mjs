import {
  readFileSync,
  writeFileSync,
  unlinkSync,
  appendFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

class SafeError extends Error {}
function requireThat(v, msg) {
  if (!v) throw new SafeError(msg);
}
export function domainConfig(domain) {
  requireThat(
    domain &&
      domain.length <= 253 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) &&
      !/(^|\.)workers\.dev$/.test(domain),
    "CUSTOM_DOMAIN 缺失或格式错误，请填小写主机名，不能带协议、端口或路径",
  );
  return { pattern: domain, custom_domain: true };
}
export function checkConflict(records, dns, name) {
  requireThat(
    records.every(
      (r) =>
        r.service === name &&
        (!r.environment || r.environment === "production"),
    ),
    "域名已绑定其他 Worker 或环境，已停止",
  );
  requireThat(!dns.length, "域名存在 DNS 记录，已停止，不会覆盖");
}
const cfg = JSON.parse(readFileSync("wrangler.jsonc", "utf8"));
const {
  CUSTOM_DOMAIN: host,
  CLOUDFLARE_ACCOUNT_ID: account,
  CLOUDFLARE_API_TOKEN: token,
  SIGN_SECRET,
  GITHUB_REPOSITORY_ID: repo,
} = process.env;
const base = "/accounts/" + account;

const configFile = ".deploy.json",
  secretFile = ".deploy-secrets.json",
  workerFile = ".deploy-worker.json";
const files = [];
function temporary(file, value) {
  writeFileSync(file, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  files.push(file);
}
const report = (s) => {
  if (process.env.NODE_TEST_CONTEXT) return;
  console.log(s);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, s + "\n\n");
};
async function cf(
  resource,
  path,
  body,
  missing = false,
  method = body ? "POST" : "GET",
) {
  const res = await fetch("https://api.cloudflare.com/client/v4" + path, {
    redirect: "error",
    method,
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  if (missing && res.status === 404) return null;
  const data = await res.json();
  requireThat(
    res.ok && data.success,
    resource +
      " 请求失败，HTTP " +
      res.status +
      "，错误码 " +
      (Number(data.errors?.[0]?.code) || "未知") +
      "。请检查权限、服务开通情况和资源冲突",
  );
  requireThat(
    !data.result_info?.total_pages || data.result_info.total_pages <= 1,
    resource + " 结果不完整，为安全起见停止",
  );
  return data.result;
}
function wrangler(stage, args, file = configFile) {
  const r = spawnSync(
    "node_modules/.bin/wrangler",
    [...args, "--config", file],
    {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        CI: "true",
        CLOUDFLARE_API_TOKEN: token,
        CLOUDFLARE_ACCOUNT_ID: account,
        WRANGLER_SEND_METRICS: "false",
      },
      timeout: 240000,
    },
  );
  const code = r.stderr?.toString().match(/code: (\d+)/)?.[1];
  requireThat(
    r.status === 0,
    stage +
      " 失败，请检查 Cloudflare 权限、配额和绑定" +
      (code ? "，错误码 " + code : ""),
  );
  report(stage + " 成功");
}
export async function deploy(api = cf, run = wrangler, check = verify) {
  const route = domainConfig(host);
  for (const k of [
    "CLOUDFLARE_ACCOUNT_ID",
    "CLOUDFLARE_API_TOKEN",
    "SIGN_SECRET",
  ])
    requireThat(process.env[k], k + " 未配置");
  requireThat(
    /^[\da-f]{32}$/i.test(account) && /^\d+$/.test(repo),
    "账号或仓库 ID 格式无效",
  );
  const admin = process.env.ADMIN_PASSWORD;
  const passwordRequired = Boolean(admin?.trim());
  const secretKeys = passwordRequired
    ? { ADMIN_PASSWORD: admin, SIGN_SECRET }
    : { SIGN_SECRET };
  requireThat(
    SIGN_SECRET.trim().length >= 32,
    "SIGN_SECRET 太短，请使用密码管理器生成 64 位随机密钥并更新 GitHub Secret",
  );
  requireThat(
    admin !== SIGN_SECRET,
    "SIGN_SECRET 必须与 ADMIN_PASSWORD 独立，请重新随机生成 SIGN_SECRET",
  );
  const name = cfg.name,
    bucket = cfg.r2_buckets[0].bucket_name,
    dbName = cfg.d1_databases[0].database_name,
    queue = cfg.queues.producers[0].queue;
  const script = base + "/workers/scripts/" + name;
  const domains = base + "/workers/domains";
  const records = await api("域名绑定", domains + "?hostname=" + host);
  let zone;
  const labels = host.split(".");
  while (labels.length >= 2 && !zone) {
    zone = (
      await api(
        "区域查询",
        "/zones?account.id=" +
          account +
          "&name=" +
          labels.join(".") +
          "&status=active",
      )
    )[0];
    labels.shift();
  }
  requireThat(zone, "未找到已激活的 Cloudflare 区域");
  checkConflict(records, [], name);
  const worker = (await api("Worker 列表", base + "/workers/scripts")).find(
    (w) => w.id === name,
  );
  let existing = [];
  if (worker) {
    const settings = await api("Worker 设置", script + "/settings");
    existing = settings.bindings;
    requireThat(
      existing.some((x) => x.name === "PROJECT_REPO" && x.text === repo),
      "同名 Worker 不属于此仓库",
    );
    requireThat(worker.tag, "无法确认 Worker 标识");
    let triggers;
    try {
      triggers = await api(
        "Workers Builds",
        base + "/builds/workers/" + worker.tag + "/triggers",
      );
    } catch (err) {
      if (
        records.length &&
        existing.some((x) => x.name === "CUSTOM_DOMAIN" && x.text === host)
      ) {
        report("无法检查 Builds，停止更新，仅验证已部署版本");
        await check();
      }
      throw err;
    }
    requireThat(
      !triggers.length,
      "请先断开当前 Worker 的 Workers Builds 触发器",
    );
    const old = await api("旧域名", domains + "?service=" + name);
    if (old.some((r) => r.hostname !== host))
      report("发现旧域名绑定，将保留，请确认后手动清理");
  }
  let db = (await api("D1 查询", base + "/d1/database?name=" + dbName)).find(
    (d) => d.name === dbName,
  );
  let q = (await api("队列查询", base + "/queues?name=" + queue)).find(
    (q) => q.queue_name === queue,
  );
  const bucketPath = base + "/r2/buckets/" + bucket;
  let b = await api("存储桶查询", bucketPath, null, true);
  const ownership = async (sql, params = []) => {
    const r = await api(
      "D1 归属校验",
      base + "/d1/database/" + db.uuid + "/query",
      { sql, params },
    );
    requireThat(r[0].success, "无法确认数据库归属");
    return r[0].results?.[0];
  };
  let owner = {};
  if (db) {
    owner = await ownership("SELECT * FROM r2_fetch_owner LIMIT 1");
    requireThat(owner?.repo === repo, "D1 归属不明");
  } else {
    requireThat(!q && !b && !worker, "缺少 D1 归属信息，拒绝接管已有资源");
    db = await api("创建 D1", base + "/d1/database", { name: dbName });
    await ownership(
      "CREATE TABLE r2_fetch_owner(repo TEXT PRIMARY KEY,bucket_date TEXT,queue_id TEXT)",
    );
    await ownership("INSERT INTO r2_fetch_owner(repo) VALUES(?)", [repo]);
  }
  requireThat(!q || q.queue_id === owner.queue_id, "同名队列归属不明");
  requireThat(
    !b || (b.creation_date && b.creation_date === owner.bucket_date),
    "同名存储桶归属不明",
  );
  if (!b) {
    await api("创建 R2", base + "/r2/buckets", { name: bucket });
    b = await api("获取存储桶", bucketPath);
    requireThat(b.creation_date, "无法确认新存储桶");
    await ownership("UPDATE r2_fetch_owner SET bucket_date=? WHERE repo=?", [
      b.creation_date,
      repo,
    ]);
  }
  const managed = await api("R2 公开访问", bucketPath + "/domains/managed");
  const custom = await api("R2 自定义域名", bucketPath + "/domains/custom");
  requireThat(
    managed.enabled === false && custom.domains.length === 0,
    "R2 必须关闭公共访问并移除公开域名",
  );
  if (!q) {
    q = await api("创建队列", base + "/queues", { queue_name: queue });
    await ownership("UPDATE r2_fetch_owner SET queue_id=? WHERE repo=?", [
      q.queue_id,
      repo,
    ]);
  }
  requireThat(
    (q.consumers || []).every(
      (x) => x.script === name || x.script_name === name,
    ),
    "队列有其他消费者",
  );
  report("已确认私有 R2、D1、Queues 及域名归属");
  cfg.d1_databases[0].database_id = db.uuid;
  cfg.vars.CUSTOM_DOMAIN = host;
  cfg.vars.PROJECT_REPO = repo;
  cfg.vars.AUTH_MODE = passwordRequired ? "password" : "open";
  if (!passwordRequired)
    report("警告：管理员免密访问已启用，所有可访问站点的人均可管理文件。");
  cfg.queues.consumers[0].max_concurrency = Number(cfg.vars.MAX_TASKS);
  cfg.routes = [route];
  // Wrangler in CI forces DNS overrides. Submit custom_domain routes separately
  // to its domains endpoint, with replacement and both override flags off.
  const { routes, ...workerConfig } = cfg;
  temporary(configFile, cfg);
  temporary(workerFile, workerConfig);
  const missing = Object.fromEntries(
    Object.entries(secretKeys).filter(
      ([name]) =>
        !existing.some((x) => x.name === name && x.type === "secret_text"),
    ),
  );
  temporary(secretFile, missing);
  run("D1 迁移", ["d1", "migrations", "apply", "DB", "--remote"]);
  run(
    "Worker 部署",
    [
      "deploy",
      ...(Object.keys(missing).length ? ["--secrets-file", secretFile] : []),
    ],
    workerFile,
  );
  const origins = routes
    .filter((r) => r.custom_domain)
    .map((r) => ({
      hostname: r.pattern,
      zone_id: zone.id,
      enabled: true,
      previews_enabled: false,
    }));
  if (
    !records.length ||
    records[0].enabled === false ||
    records[0].previews_enabled
  ) {
    // Use the same read-only conflict calculation as Wrangler. This doesn't
    // require reading the zone's raw DNS records or granting DNS edit rights.
    const diff = await api(
      "Worker 域名冲突预检",
      script + "/domains/changeset?replace_state=false",
      origins,
    );
    requireThat(
      Array.isArray(diff?.conflicting) && Array.isArray(diff?.updated),
      "域名预检返回不完整，拒绝绑定",
    );
    checkConflict(records, diff.conflicting, name);
    requireThat(
      !diff.updated.some(
        (x) => x.modified && !records.some((r) => r.id && r.id === x.id),
      ),
      "域名归属发生变化，已停止",
    );
    await api(
      "绑定自定义域名，若冲突请人工检查",
      script + "/domains/records",
      {
        origins,
        override_scope: false,
        override_existing_origin: false,
        override_existing_dns_record: false,
      },
      false,
      "PUT",
    );
  }
  const access = await api("默认域名状态", script + "/subdomain");
  requireThat(
    !access.enabled && !access.previews_enabled,
    "请检查默认访问入口",
  );
  await check();
}
async function verify() {
  const origin = "https://" + host,
    challenge = randomUUID(),
    proof = createHmac("sha256", SIGN_SECRET)
      .update("health:" + challenge)
      .digest("hex");
  const request = (path, opts = {}) =>
    fetch(origin + path, {
      ...opts,
      signal: AbortSignal.timeout(15000),
      redirect: "error",
    });
  let ok = false;
  for (let i = 0; i < 24 && !ok; i++) {
    try {
      await resolve4(host);
      const health = await (
        await request("/health", { headers: { "X-Challenge": challenge } })
      ).json();
      if (
        health.ok &&
        health.service === "r2-fetch" &&
        health.proof === proof &&
        (await request("/")).ok
      )
        ok = true;
    } catch {}
    if (!ok) await sleep(10000);
  }
  requireThat(
    ok,
    "DNS、HTTPS 或 Worker 身份检查超时，请检查证书和 SIGN_SECRET",
  );
  report("HTTPS、DNS 和健康检查通过。访问地址为 https://{CUSTOM_DOMAIN}/");
  let cookie = "";
  async function call(path, body) {
    const operation =
      path === "jobs" ? (body ? "提交" : "进度") : path.split("/").at(-1);
    let res;
    for (let i = 0; i < 3; i++) {
      res = await request("/api/" + path, {
        method: body ? "POST" : "GET",
        headers: {
          origin,
          ...(cookie ? { cookie } : {}),
          "Content-Type": "application/json",
          "X-R2-Fetch": "1",
        },
        body: JSON.stringify(body),
      });
      if (res.ok) break;
      const text = await res.text();
      const code = text.match(
        /(?:error code:|Error|data-code=)[" ]*(1\d{3})\b/i,
      )?.[1];
      const reason =
        operation +
        " 检查 HTTP " +
        res.status +
        (code ? " Cloudflare " + code : "");
      if (
        res.status < 500 ||
        i === 2 ||
        !["login", "进度", "link"].includes(operation)
      )
        throw new SafeError(reason);
      report(reason + "，等待边缘节点就绪后重试");
      await sleep(5000);
    }
    if (path === "login") cookie = res.headers.get("set-cookie").split(";")[0];
    return res.json();
  }
  const password = process.env.ADMIN_PASSWORD;
  if (password?.trim()) {
    requireThat(
      (await request("/api/jobs")).status === 401,
      "已配置管理密码，但未登录访问检查未返回 401",
    );
    await call("login", { password });
    report("线上登录通过");
  } else {
    requireThat(
      (await call("jobs")).passwordRequired === false,
      "免密访问验证失败",
    );
    report("线上免密访问通过");
  }
  const source =
    "https://raw.githubusercontent.com/github/gitignore/main/Node.gitignore";
  const name = "smoke-" + randomUUID();
  let id;
  try {
    const original = await fetch(source, {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    requireThat(
      original.ok && +original.headers.get("content-length") < 65536,
      "公开测试源不可用",
    );
    const content = await original.text();
    const r = await call("jobs", { urls: [source + "?test=" + name], name });
    requireThat(!r.errors.length, "测试文件重复或不在白名单");
    for (let i = 0; i < 30; i++) {
      await sleep(3000);
      const j = (await call("jobs")).jobs.find((x) => x.name === name);
      requireThat(j, "未找到测试任务");
      id = j.id;
      requireThat(j.state !== "failed", "测试文件转存失败，请检查源站与队列");
      if (j.state === "complete") {
        const link = new URL((await call("jobs/" + id + "/link", {})).url);
        requireThat(link.origin === origin, "下载域名错误");
        const path = link.pathname + link.search;
        const download = await request(path);
        requireThat(
          download.ok && (await download.text()) === content,
          "下载内容校验失败",
        );
        await call("jobs/" + id + "/delete", {});
        id = null;
        requireThat((await request(path)).status === 403, "删除后链接未失效");
        report("线上转存、下载、内容比对和删除通过");
        return;
      }
    }
    throw new SafeError("测试转存超时");
  } finally {
    if (id)
      await call("jobs/" + id + "/delete", {}).catch(() =>
        report("测试文件等待自动过期"),
      );
    if (cookie) await call("logout", {});
  }
}
export function cleanup() {
  for (const f of files.splice(0))
    try {
      unlinkSync(f);
    } catch {}
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    await deploy();
  } catch (err) {
    report(
      "部署或验证失败：" +
        (err instanceof SafeError
          ? err.message
          : "网络或运行时错误，已隐藏敏感详情"),
    );
    process.exitCode = 1;
  } finally {
    cleanup();
  }
}
