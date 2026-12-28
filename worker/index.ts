import { Hono } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { bodyLimit } from "hono/body-limit";
import {
  check,
  hash,
  Invalid,
  job,
  mac,
  now,
  options,
  range,
  signed,
  sql,
  type Env,
  type Message,
} from "./core";
import { consume, create, remove, sweep } from "./tasks";

export const app = new Hono<{
  Bindings: Env;
  Variables: { session: string; passwordRequired: boolean };
}>();
app.onError((err, c) =>
  err instanceof Invalid
    ? c.json({ error: err.message }, 400)
    : c.json({ error: "服务暂不可用，请稍后再试" }, 503),
);
app.use("*", async (c, next) => {
  c.header("Cache-Control", "private, no-store");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Referrer-Policy", "no-referrer");
  if (
    !c.env.CUSTOM_DOMAIN ||
    new URL(c.req.url).origin !== "https://" + c.env.CUSTOM_DOMAIN
  )
    return c.text("域名未启用", 403);
  await next();
});
app.get("/health", async (c) => {
  await sql(c.env, "SELECT id FROM jobs LIMIT 1").all();
  const challenge = c.req.header("X-Challenge");
  return c.json({
    ok: true,
    service: "r2-fetch",
    proof: challenge && (await mac(c.env, "health:" + challenge)),
  });
});
app.use(
  "/api/*",
  bodyLimit({
    maxSize: 49152,
    onError: (c) => c.json({ error: "请求过大" }, 413),
  }),
);
const cookie = "__Host-r2fetch";
const attrs = {
  path: "/",
  httpOnly: true,
  secure: true,
  sameSite: "Strict",
} as const;
app.use("/api/*", async (c, next) => {
  const e = c.env;
  if (!e.SIGN_SECRET || e.SIGN_SECRET.trim().length < 32)
    return c.json({ error: "请配置签名密钥" }, 503);
  // Actions may retain an existing Worker secret after its GitHub counterpart is removed.
  const admin = e.AUTH_MODE === "open" ? undefined : e.ADMIN_PASSWORD;
  const passwordRequired = Boolean(admin?.trim());
  c.set("passwordRequired", passwordRequired);
  if (c.req.method !== "GET") {
    if (
      c.req.header("Origin") !== "https://" + e.CUSTOM_DOMAIN ||
      c.req.header("X-R2-Fetch") !== "1"
    )
      return c.json({ error: "请求来源无效" }, 403);
    const login = c.req.path === "/api/login";
    const k =
      (login ? "login" : "write") +
      (await hash(c.req.header("CF-Connecting-IP") || "local"));
    const t = now();
    const count = await sql(
      e,
      `INSERT INTO limits VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET
 n=CASE WHEN end<=? THEN 1 ELSE n+1 END,end=CASE WHEN end<=? THEN excluded.end ELSE end END RETURNING n`,
      k,
      t + (login ? 600 : 60),
      t,
      t,
    ).first<number>("n");
    if (!count || count > (login ? 5 : 90))
      return c.json({ error: "操作过于频繁，请稍后再试" }, 429);
    if (!passwordRequired && (login || c.req.path === "/api/logout"))
      return c.json({ ok: true, passwordRequired: false });
    if (login && admin) {
      const { password } = await c.req.json<{ password: string }>();
      if (
        typeof password !== "string" ||
        (await hash(password)) !== (await hash(admin))
      )
        return c.json({ error: "密码错误" }, 401);
      const token = crypto.randomUUID();
      await e.DB.batch([
        sql(e, "DELETE FROM limits WHERE k=?", k),
        sql(
          e,
          "INSERT INTO sessions VALUES(?,?)",
          await mac(e, token + admin),
          t + 43200,
        ),
      ]);
      setCookie(c, cookie, token, { ...attrs, maxAge: 43200 });
      return c.json({ ok: true });
    }
  }
  if (!passwordRequired) return next();
  const token = getCookie(c, cookie);
  const session = token && (await mac(e, token + admin));
  if (
    !session ||
    !(await sql(
      e,
      "SELECT id FROM sessions WHERE id=? AND end>?",
      session,
      now(),
    ).first())
  )
    return c.json({ error: "请登录" }, 401);
  c.set("session", session);
  await next();
});
app.post("/api/logout", async (c) => {
  await sql(c.env, "DELETE FROM sessions WHERE id=?", c.get("session")).run();
  setCookie(c, cookie, "", { ...attrs, maxAge: 0 });
  return c.json({ ok: true });
});
app.get("/api/jobs", async (c) => {
  const e = c.env;
  const { results } = await sql(
    e,
    `SELECT id,name,state,started,finished,expires,done,size,mime,error,linkEnd,reserved FROM jobs WHERE state!='deleting' ORDER BY created DESC`,
  ).all();
  return c.json({
    jobs: results,
    passwordRequired: c.get("passwordRequired"),
    capacity: +e.MAX_STORAGE,
    maximum: Math.min(5e9, +e.MAX_FILE_SIZE),
    ttl: +e.FILE_TTL,
    linkTTL: +e.LINK_TTL,
    time: now(),
  });
});
app.post("/api/jobs", async (c) => {
  const { urls, name, ttl } = await c.req.json<{
    urls: string[];
    name?: string;
    ttl?: number;
  }>();
  check(
    Array.isArray(urls) &&
      urls.length > 0 &&
      urls.length <= 10 &&
      urls.every((x) => typeof x === "string") &&
      typeof (name ?? "") === "string",
    "一次可提交 1 至 10 个链接",
  );
  const errors = [];
  for (const [i, url] of urls.entries()) {
    try {
      await create(c.env, url, urls.length === 1 ? name : "", ttl);
    } catch (err) {
      if (!(err instanceof Invalid)) throw err;
      errors.push("第 " + (i + 1) + " 条：" + err.message);
    }
  }
  return c.json({ errors });
});
app.post("/api/jobs/:id/:action", async (c) => {
  const { id, action } = c.req.param(),
    e = c.env;
  const j = await job(e, id);
  check(j, "文件不存在");
  if (action === "cancel" || action === "delete")
    await remove(e, id, action === "cancel");
  else if (action === "retry") {
    check(
      ["failed", "cancelled"].includes(j.state) && !j.dirty && !j.lease,
      "任务尚未清理完毕",
    );
    await create(e, j.url, j.custom ? j.name : "", j.ttl);
    await sql(e, "DELETE FROM jobs WHERE id=?", id).run();
  } else {
    check(j.state === "complete" && j.expires > now(), "文件未完成或已过期");
    if (action === "revoke")
      await sql(
        e,
        "UPDATE jobs SET nonce=NULL,linkEnd=NULL WHERE id=?",
        id,
      ).run();
    else {
      check(["link", "renew"].includes(action), "操作不存在");
      if (action === "renew") {
        const { ttl } = await c.req.json<{ ttl: number }>();
        check(options.includes(ttl), "无效的有效期");
        j.linkEnd = Math.min(now() + ttl, j.expires);
        j.nonce = crypto.randomUUID();
        await sql(
          e,
          "UPDATE jobs SET nonce=?,linkEnd=? WHERE id=?",
          j.nonce,
          j.linkEnd,
          id,
        ).run();
      }
      check(j.nonce && j.linkEnd > now(), "链接已失效，请重新生成");
      return c.json({ url: await signed(e, j) });
    }
  }
  return c.json({ ok: true });
});
app.get("/d/:id/:name", async (c) => {
  const e = c.env,
    j = await job(e, c.req.param("id"));
  if (
    !j ||
    !e.SIGN_SECRET ||
    !j.nonce ||
    j.state !== "complete" ||
    j.linkEnd <= now() ||
    j.expires <= now() ||
    (await hash(c.req.url)) !== (await hash(await signed(e, j)))
  )
    return c.text("链接无效或已过期", 403);
  const raw = c.req.header("Range"),
    r = raw && range(raw, j.size);
  c.header("Accept-Ranges", "bytes");
  if (raw && !r) {
    c.header("Content-Range", "bytes */" + j.size);
    return c.body(null, 416);
  }
  const obj =
    c.req.method === "HEAD"
      ? await e.BUCKET.head(j.id)
      : await e.BUCKET.get(j.id, r ? { range: r } : {});
  if (!obj) return c.notFound();
  c.header("Content-Security-Policy", "sandbox; default-src 'none'");
  c.header(
    "Content-Disposition",
    "attachment; filename=\"download\"; filename*=UTF-8''" +
      encodeURIComponent(j.name).replace(
        /['()*]/g,
        (x) => "%" + x.charCodeAt(0).toString(16),
      ),
  );
  c.header("Content-Type", "application/octet-stream");
  c.header("Content-Length", String(r ? r.length : j.size));
  if (r)
    c.header(
      "Content-Range",
      "bytes " + r.offset + "-" + (r.offset + r.length - 1) + "/" + j.size,
    );
  return new Response("body" in obj ? (obj as R2ObjectBody).body : null, {
    headers: c.res.headers,
    status: r ? 206 : 200,
  });
});
export default {
  fetch: app.fetch,
  async queue(batch: MessageBatch<Message>, env: Env) {
    for (const msg of batch.messages) await consume(env, msg.body);
  },
  async scheduled(_event: ScheduledController, env: Env) {
    await sweep(env);
  },
};
