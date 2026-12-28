import { Miniflare } from "miniflare";
import { build } from "esbuild";
import { readFileSync } from "node:fs";
export const origin = "https://fetch.example.com";
export const password = crypto.randomUUID();
export const chunk = 5242880;
export async function runtime(overrides = {}) {
  const config = JSON.parse(readFileSync("wrangler.jsonc"));
  const script = (
    await build({
      entryPoints: ["worker/index.ts"],
      bundle: true,
      write: false,
      format: "esm",
    })
  ).outputFiles[0].text;
  const requests = [];
  let failed = false;
  const mf = new Miniflare({
    modules: true,
    script,
    compatibilityDate: config.compatibility_date,
    bindings: Object.fromEntries(
      Object.entries({
        ...config.vars,
        CUSTOM_DOMAIN: "fetch.example.com",
        SIGN_SECRET: crypto.randomUUID(),
        ADMIN_PASSWORD: password,
        CHUNK_SIZE: String(chunk),
        MAX_STORAGE: String(2 * chunk),
        ...overrides,
      }).filter(([, value]) => value !== undefined),
    ),
    d1Databases: ["DB"],
    r2Buckets: ["BUCKET"],
    queueProducers: { DOWNLOAD_QUEUE: "download" },
    queueConsumers: { download: { maxBatchSize: 1, maxBatchTimeout: 0 } },
    outboundService: async (req) => {
      const u = new URL(req.url);
      if (u.hostname === "cloudflare-dns.com")
        return Response.json({
          Status: 0,
          Answer: [
            {
              type: 1,
              data:
                u.searchParams.get("name") === "private.example.com"
                  ? "127.0.0.1"
                  : "93.184.216.34",
            },
          ],
        });
      if (u.pathname === "/redirect")
        return Response.redirect("https://cdn.example.com/sample");
      if (u.pathname === "/unsafe")
        return Response.redirect("http://169.254.169.254/data");
      if (u.pathname === "/huge")
        return new Response("x", {
          status: 206,
          headers: {
            "Content-Range": "bytes 0-0/5000000001",
            "content-length": "1",
          },
        });
      if (u.pathname === "/slow") await new Promise((r) => setTimeout(r, 500));
      if (
        u.pathname === "/large" ||
        u.pathname === "/changed" ||
        u.pathname === "/bad"
      ) {
        const [a, b] = req.headers.get("range").slice(6).split("-").map(Number);
        requests.push([a, b]);
        if (a && u.pathname === "/large" && !failed) {
          failed = true;
          return new Response("retry", { status: 503 });
        }
        const data = new Uint8Array(b - a + 1).fill(a ? 2 : 1);
        return new Response(data, {
          status: 206,
          headers: {
            "content-range":
              "bytes " +
              (b && u.pathname === "/bad" ? 42 : a) +
              "-" +
              b +
              "/" +
              (chunk + 9),
            "content-length": String(data.length),
            etag: a && u.pathname === "/changed" ? '"changed"' : '"stable"',
          },
        });
      }
      return new Response("hello world", {
        headers: {
          "content-length": "11",
          "content-disposition":
            "attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87.html",
          "content-type": "text/html",
        },
      });
    },
  });
  const db = await mf.getD1Database("DB");
  for (const s of readFileSync("migrations/0001_init.sql", "utf8").split(";"))
    if (s.trim()) await db.prepare(s).run();
  return { mf, db, requests };
}
