import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
delete process.env.GITHUB_STEP_SUMMARY;
Object.assign(process.env, {
  CUSTOM_DOMAIN: "fetch.example.com",
  ADMIN_PASSWORD: crypto.randomUUID(),
  SIGN_SECRET: crypto.randomUUID(),
  GITHUB_REPOSITORY_ID: "123",
  CLOUDFLARE_ACCOUNT_ID: "1".repeat(32),
  CLOUDFLARE_API_TOKEN: "test",
});
const { deploy, cleanup, domainConfig, checkConflict } =
  await import("../scripts/deploy.mjs");
test("域名校验与冲突保护", () => {
  for (const h of [
    undefined,
    "https://x.com",
    "x.com:90",
    "a.workers.dev",
    "x.com/path",
    "a.com\n",
    "*.x.com",
    "-foo.example.com",
  ])
    assert.throws(() => domainConfig(h));
  assert.throws(() => checkConflict([], [{}], "r2-fetch"));
  assert.throws(() => checkConflict([{ service: "other" }], [], "r2-fetch"));
});
test("模拟资源创建、重复部署及密钥保留", async () => {
  let db, bucket, queue, worker, domain;
  const owner: any = {};
  const bindings = new Set<string>();
  const original = process.env.ADMIN_PASSWORD;
  let creates = 0,
    writes = 0,
    checks = 0;
  const api = async (s: string, p: string, b: any) => {
    if (p.includes("/query")) {
      if (b.sql.startsWith("INSERT")) owner.repo = b.params[0];
      if (b.sql.includes("SET bucket_date")) owner.bucket_date = b.params[0];
      if (b.sql.includes("SET queue_id")) owner.queue_id = b.params[0];
      return [{ success: true, results: [owner] }];
    }
    switch (s) {
      case "域名绑定":
      case "旧域名":
        return domain ? [domain] : [];
      case "区域查询":
        return [{ id: "zone" }];
      case "Worker 域名冲突预检":
        return { conflicting: [], updated: [] };
      case "Worker 列表":
        return worker ? [worker] : [];
      case "Worker 设置":
        return {
          bindings: [
            { name: "PROJECT_REPO", text: "123" },
            ...[...bindings].map((name) => ({
              name,
              type: "secret_text",
            })),
          ],
        };
      case "Workers Builds":
        return [];
      case "D1 查询":
        return db ? [db] : [];
      case "队列查询":
        return queue ? [queue] : [];
      case "存储桶查询":
      case "获取存储桶":
        return bucket;
      case "创建 D1":
        creates++;
        return (db = { ...b, uuid: crypto.randomUUID() });
      case "创建 R2":
        creates++;
        return (bucket = { ...b, creation_date: "today" });
      case "R2 公开访问":
        return { enabled: false };
      case "R2 自定义域名":
        return { domains: [] };
      case "创建队列":
        creates++;
        return (queue = { ...b, queue_id: "id" });
      case "绑定自定义域名，若冲突请人工检查":
        assert.equal(b.override_existing_dns_record, false);
        assert.equal(b.override_scope, false);
        creates++;
        return (domain = { service: "r2-fetch" });
      case "默认域名状态":
        return { enabled: false, previews_enabled: false };
      default:
        throw Error(s);
    }
  };
  const run = (_s: string, args: string[], file?: string) => {
    const cfg = JSON.parse(readFileSync(file || ".deploy.json", "utf8"));
    const enabled = !!process.env.ADMIN_PASSWORD?.trim();
    assert.equal(cfg.vars.AUTH_MODE, enabled ? "password" : "open");
    const secrets = JSON.parse(readFileSync(".deploy-secrets.json", "utf8"));
    if (!enabled) assert(!("ADMIN_PASSWORD" in secrets));
    if (!worker) assert(secrets.SIGN_SECRET);
    if (!file) assert(cfg.routes[0].custom_domain);
    else {
      assert(!cfg.routes);
      worker = { id: "r2-fetch", tag: "tag" };
    }
    if (args.includes("--secrets-file")) {
      writes++;
      Object.keys(secrets).forEach((k) => bindings.add(k));
    }
  };
  for (const admin of [undefined, "", "  ", original, "", original]) {
    if (admin === undefined) delete process.env.ADMIN_PASSWORD;
    else process.env.ADMIN_PASSWORD = admin;
    try {
      await deploy(api, run, () => checks++);
    } finally {
      cleanup();
    }
  }
  assert.equal(checks, 6);
  assert.equal(creates, 4);
  assert.equal(writes, 2);
  owner.repo = "unrelated";
  await assert.rejects(deploy(api, run), /归属/);
});
