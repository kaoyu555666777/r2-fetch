import test from "node:test";
import assert from "node:assert/strict";
import { runtime, origin, password, chunk } from "./runtime.mjs";
import { filename, publicIP, target, sizeOf, range } from "../worker/core";
test("安全策略、长度与范围", () => {
  for (const h of [
    "127.0.0.1",
    "0x7f000001",
    "2130706433",
    "[::1]",
    "[::ffff:127.0.0.1]",
    "localhost",
    "foo.local",
    "x.com:123",
    "user@x.com",
  ])
    assert.throws(() => target("http://" + h, {} as any));
  for (const ip of [
    "10.0.0.2",
    "::1",
    "::ffff:10.0.0.1",
    "169.254.169.254",
    "192.168.0.1",
    "fc00::1",
    "100.64.0.1",
  ])
    assert(!publicIP(ip));
  assert.throws(() =>
    target("https://x.com", { SOURCE_HOSTS: "y.com" } as any),
  );
  assert.throws(() => sizeOf({} as any, new Response("abc")));
  assert(!/[\/\r\n<>]/.test(filename("../x\n<>")));
  assert.deepEqual(range("bytes=-3", 9), { offset: 6, length: 3 });
  assert(!range("bytes=1-0", 9));
});
test("Cloudflare 本地集成", async (t) => {
  const { mf, db, requests } = await runtime();
  t.after(() => mf.dispose());
  let cookie = "";
  const api = (path: string, data?: unknown, headers = {}) =>
    mf.dispatchFetch(origin + path, {
      method: data ? "POST" : "GET",
      headers: {
        cookie,
        origin,
        "X-R2-Fetch": "1",
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(data),
    });
  const post = async (path: string, data = {}) => {
    const r = await api("/api/" + path, data);
    const body: any = await r.json();
    assert.equal(r.status, 200, JSON.stringify(body));
    return body;
  };
  const row = (id: string) =>
    db.prepare("select * from jobs where id=?").bind(id).first();
  async function wait(id: string, state: string) {
    for (let i = 0; i < 150; i++) {
      const j = await row(id);
      if (j?.state === state) return j;
      if (j?.state === "failed") throw Error(j.error);
      await new Promise((r) => setTimeout(r, 100));
    }
    throw Error("超时 " + (await row(id))?.state);
  }
  async function add(path: string) {
    const { errors } = await post("jobs", {
      urls: ["https://cdn.example.com/" + path],
    });
    assert.deepEqual(errors, []);
    return (await db.prepare("select id from jobs order by rowid desc").first())
      .id;
  }
  assert.equal((await api("/api/jobs")).status, 401);
  assert.equal(
    (
      await api(
        "/api/login",
        { password },
        { origin: "https://other.example.com" },
      )
    ).status,
    403,
  );
  const login = await api("/api/login", { password });
  assert.equal(login.status, 200);
  const set = login.headers.get("set-cookie")!;
  assert.match(set, /HttpOnly/);
  assert.match(set, /Secure/);
  assert.match(set, /SameSite=Strict/i);
  cookie = set.split(";")[0];
  await t.test(
    "安全重定向、中文名、签名、HEAD、断点续传、撤销、过期和删除",
    async () => {
      const id = await add("redirect"),
        j = await wait(id, "complete");
      assert.equal(j.name, "中文.html");
      assert.equal(
        (await post("jobs", { urls: ["https://cdn.example.com/redirect"] }))
          .errors.length,
        1,
      );
      const path = "jobs/" + id + "/";
      const { url } = await post(path + "link");
      const get = (u = url, headers = {}) => mf.dispatchFetch(u, { headers });
      const head = await mf.dispatchFetch(url, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("content-length"), "11");
      assert.match(head.headers.get("content-disposition")!, /attachment/);
      assert.equal(await (await get()).text(), "hello world");
      assert.equal((await get(url + "f")).status, 403);
      const part = await get(url, { Range: "bytes=2-5" });
      assert.equal(part.status, 206);
      assert.equal(await part.text(), "llo ");
      assert.equal((await get(url, { Range: "bytes=12-" })).status, 416);
      await post(path + "revoke");
      assert.equal((await get()).status, 403);
      const fresh = await post(path + "renew", { ttl: 600 });
      assert.equal((await get(fresh.url)).status, 200);
      await db.prepare("UPDATE jobs SET linkEnd=1 WHERE id=?").bind(id).run();
      assert.equal((await get(fresh.url)).status, 403);
      await post(path + "delete");
      assert.equal(await row(id), null);
      assert.equal(await (await mf.getR2Bucket("BUCKET")).head(id), null);
    },
  );
  await t.test("拒绝非公网 DNS、危险跳转、超限、源变更、错误分片", async () => {
    for (const path of ["unsafe", "huge", "changed", "bad"]) {
      const id = await add(path);
      const j = await wait(id, "failed");
      assert.match(j.error, /禁止|限制|变化/);
    }
    await post("jobs", { urls: ["https://private.example.com/file"] });
    await wait(
      (await db.prepare("SELECT id FROM jobs ORDER BY rowid DESC").first()).id,
      "failed",
    );
  });
  await t.test("取消与手动重试", async () => {
    const id = await add("slow");
    await post("jobs/" + id + "/cancel");
    await wait(id, "cancelled");
    await new Promise((r) => setTimeout(r, 800));
    await post("jobs/" + id + "/retry");
    await wait(
      (await db.prepare("SELECT id FROM jobs ORDER BY rowid DESC").first()).id,
      "complete",
    );
  });
  await t.test("分片重试、重复消息、合并内容、定时清理", async () => {
    requests.length = 0;
    const id = await add("large");
    const q = await mf.getQueueProducer("DOWNLOAD_QUEUE");
    await q.send({ id, step: 0 });
    const j = await wait(id, "complete");
    assert.deepEqual(requests, [
      [0, 0],
      [0, chunk - 1],
      [chunk, chunk + 8],
      [chunk, chunk + 8],
    ]);
    const bucket = await mf.getR2Bucket("BUCKET");
    const data = new Uint8Array(await (await bucket.get(id)).arrayBuffer());
    assert.equal(data.length, chunk + 9);
    assert(data.subarray(0, chunk).every((n) => n === 1));
    assert(data.subarray(chunk).every((n) => n === 2));
    assert.equal(j.expires - j.finished, 43200);
    await db.prepare("UPDATE jobs SET expires=1 WHERE id=?").bind(id).run();
    await (await mf.getWorker()).scheduled();
    assert.equal(await row(id), null);
    assert.equal(await bucket.head(id), null);
  });
  await t.test("容量预留与并发上限", async () => {
    const ids = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        post("jobs", { urls: ["https://cdn.example.com/slow?q=" + n] }),
      ),
    );
    assert.equal(
      (
        await db
          .prepare("select count(*) n from jobs where state='running'")
          .first()
      ).n,
      3,
    );
    assert.equal(
      (
        await db
          .prepare("select count(*) n from jobs where state='waiting'")
          .first()
      ).n,
      1,
    );
    await db
      .prepare("UPDATE jobs SET reserved=? WHERE state='complete'")
      .bind(chunk * 2)
      .run();
    const id = (
      await db.prepare("select id from jobs order by rowid desc").first()
    ).id;
    assert.match((await wait(id, "failed")).error, /容量不足/);
  });
  await post("logout");
  assert.equal((await api("/api/jobs")).status, 401);
  for (let n = 0; n < 6; n++)
    assert.equal(
      (await api("/api/login", { password: "bad" })).status,
      n === 5 ? 429 : 401,
    );
});

for (const [label, bindings] of Object.entries({
  未设置: { ADMIN_PASSWORD: undefined },
  空字符串: { ADMIN_PASSWORD: "" },
  空白: { ADMIN_PASSWORD: "  " },
  部署后保留旧密码: { AUTH_MODE: "open" },
})) {
  test("免密访问：" + label, async (t) => {
    const { mf, db } = await runtime(bindings);
    t.after(() => mf.dispose());
    const jobs = await mf.dispatchFetch(origin + "/api/jobs");
    assert.equal(jobs.status, 200);
    assert.equal(((await jobs.json()) as any).passwordRequired, false);
    assert.equal(jobs.headers.get("set-cookie"), null);
    const post = (path: string, from = origin) =>
      mf.dispatchFetch(origin + "/api/" + path, {
        method: "POST",
        headers: {
          origin: from,
          "X-R2-Fetch": "1",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ urls: ["https://cdn.example.com/sample"] }),
      });
    assert.equal((await post("jobs", "https://other.example.com")).status, 403);
    assert.equal((await post("jobs")).status, 200);
    assert.equal((await post("login")).headers.get("set-cookie"), null);
    assert.equal(
      await db.prepare("SELECT count(*) AS n FROM sessions").first("n"),
      0,
    );
    assert.equal(
      (await mf.dispatchFetch(origin + "/d/invalid/file")).status,
      403,
    );
  });
}
test("免密管理仍需签名密钥", async (t) => {
  const { mf } = await runtime({ ADMIN_PASSWORD: "", SIGN_SECRET: "" });
  t.after(() => mf.dispose());
  assert.equal((await mf.dispatchFetch(origin + "/api/jobs")).status, 503);
});
