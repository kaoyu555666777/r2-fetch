import {
  check,
  detect,
  filename,
  hash,
  Invalid,
  job,
  now,
  options,
  sizeOf,
  source,
  sql,
  target,
  type Env,
  type Job,
  type Message,
} from "./core";

const active = "('running','merging')";
export async function create(
  e: Env,
  raw: string,
  name = "",
  ttl = +e.LINK_TTL,
) {
  const url = target(raw, e).href,
    fingerprint = await hash(url),
    id = crypto.randomUUID();
  check(options.includes(ttl) || ttl === +e.LINK_TTL, "无效的有效期");
  const result = await sql(
    e,
    `INSERT INTO jobs(id,url,fingerprint,name,custom,created,updated,ttl)
 SELECT ?,?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM jobs WHERE fingerprint=? AND state IN ('waiting','running','merging','complete'))
 AND (SELECT count(*) FROM jobs WHERE state='waiting')<100`,
    id,
    url,
    fingerprint,
    name ? filename(name) : detect(url),
    +!!name,
    now(),
    now(),
    ttl,
    fingerprint,
  ).run();
  check(result.meta.changes, "链接已存在或等待队列已满");
  await pump(e);
  return id;
}
// A single SQLite statement acquires slots, including when several producers race.
export async function pump(e: Env) {
  const { results } = await sql(
    e,
    `UPDATE jobs SET state='running',started=?,updated=? WHERE id IN
 (SELECT id FROM jobs WHERE state='waiting' ORDER BY created,rowid LIMIT
 (SELECT max(0,?-count(*)) FROM jobs WHERE state IN ${active})) RETURNING id,step`,
    now(),
    now(),
    +e.MAX_TASKS,
  ).all<Message>();
  for (const m of results) await e.DOWNLOAD_QUEUE.send(m);
}
export async function cleanup(e: Env, id: string) {
  const j = await job(e, id);
  if (
    !j ||
    !["failed", "cancelled", "expired", "deleting"].includes(j.state) ||
    j.lease > now()
  )
    return;
  if (j.upload) {
    try {
      await e.BUCKET.resumeMultipartUpload(id, j.upload).abort();
    } catch (err) {
      if (!/NoSuchUpload|10024|does not exist/i.test(String(err))) throw err;
    }
  }
  if (j.dirty) await e.BUCKET.delete(id);
  await sql(
    e,
    "UPDATE jobs SET dirty=0,reserved=0,upload=NULL,lease=0,owner=NULL WHERE id=?",
    id,
  ).run();
  await sql(
    e,
    "DELETE FROM jobs WHERE id=? AND state IN ('expired','deleting')",
    id,
  ).run();
}
export async function remove(e: Env, id: string, cancel = false) {
  const r = await sql(
    e,
    `UPDATE jobs SET state=?,nonce=NULL,updated=? WHERE id=? ${cancel ? "AND state IN ('waiting','running','merging')" : ""}`,
    cancel ? "cancelled" : "deleting",
    now(),
    id,
  ).run();
  check(r.meta.changes, "任务状态已变更");
  await cleanup(e, id);
  await pump(e);
}
async function stream<T>(
  r: Response,
  length: number,
  write: (s: ReadableStream<Uint8Array>) => Promise<T>,
) {
  check(
    r.body && Number(r.headers.get("content-length")) === length,
    "分片长度不符",
  );
  // Native byte counting and backpressure. No buffering a 32 MiB part in JS.
  const pipe = new FixedLengthStream(length);
  const [, value] = await Promise.all([
    r.body.pipeTo(pipe.writable),
    write(pipe.readable),
  ]);
  return value;
}
async function transfer(e: Env, j: Job) {
  const { id, owner } = j;
  const update = async (q: string, ...values: unknown[]) => {
    const r = await sql(
      e,
      `UPDATE jobs SET ${q},updated=? WHERE id=? AND owner=? AND state IN ${active}`,
      ...values,
      now(),
      id,
      owner,
    ).run();
    check(r.meta.changes, "任务已取消");
  };
  async function next(q: string, ...values: unknown[]) {
    await update(
      q + ",step=step+1,lease=0,owner=NULL,attempts=0,error=NULL",
      ...values,
    );
    await e.DOWNLOAD_QUEUE.send({ id, step: j.step + 1 });
  }
  async function finish(size: number) {
    const obj = await e.BUCKET.head(id);
    check(obj && obj.size === size, "合并后长度校验失败");
    const t = now();
    await update(
      "state='complete',done=size,finished=?,expires=?,nonce=?,linkEnd=?,upload=NULL,url='',parts='[]',lease=0,owner=NULL,error=NULL",
      t,
      t + +e.FILE_TTL,
      crypto.randomUUID(),
      t + Math.min(j.ttl, +e.FILE_TTL),
    );
  }
  if (j.state === "merging") {
    if (!(await e.BUCKET.head(id))) {
      const list: R2UploadedPart[] = JSON.parse(j.parts);
      check(
        list.length === Math.ceil(j.size / j.chunk) &&
          list.every((p, i) => p.partNumber === i + 1),
        "分片不完整",
      );
      await e.BUCKET.resumeMultipartUpload(id, j.upload).complete(list);
    }
    return finish(j.size);
  }
  if (!j.upload) {
    if (j.dirty && (await e.BUCKET.head(id))) return finish(j.size);
    let res = await source(e, j.url, 0, 0);
    const size = sizeOf(e, res),
      chunk = +e.CHUNK_SIZE,
      tag = res.headers.get("etag");
    const name = j.custom
      ? j.name
      : detect(res.url || j.url, res.headers.get("content-disposition") || "");
    check(
      chunk >= 5242880 && chunk <= 67108864 && Number.isInteger(chunk),
      "分片大小配置错误",
    );
    const multi = size > chunk;
    if (multi)
      check(
        res.status === 206 && tag && /^"[^"]*"$/.test(tag),
        "大文件需要支持 Range 和强 ETag 的源站",
      );
    const r = await sql(
      e,
      `UPDATE jobs SET size=?,reserved=?,name=?,mime=?,etag=?,chunk=?,dirty=1 WHERE id=? AND owner=? AND state='running'
 AND (SELECT coalesce(sum(reserved),0) FROM jobs WHERE id<>?)<=?`,
      size,
      size,
      name,
      (res.headers.get("content-type") || "application/octet-stream").slice(
        0,
        128,
      ),
      tag,
      chunk,
      id,
      owner,
      id,
      +e.MAX_STORAGE - size,
    ).run();
    check(r.meta.changes, "容量不足或任务已取消");
    if (multi) {
      await res.body?.cancel();
      const mp = await e.BUCKET.createMultipartUpload(id);
      try {
        await update("upload=?", mp.uploadId);
      } catch (err) {
        await mp.abort();
        throw err;
      }
      return next("done=0");
    }
    if (res.status === 206 && size > 1) {
      await res.body?.cancel();
      res = await source(
        e,
        j.url,
        0,
        size - 1,
        tag?.startsWith('"') ? tag : undefined,
      );
      check(
        res.status === 200
          ? !res.headers.has("content-range")
          : res.headers.get("content-range") ===
              "bytes 0-" + (size - 1) + "/" + size,
        "响应范围错误",
      );
    }
    await stream(res, size, (s) => e.BUCKET.put(id, s));
    return finish(size);
  }
  const end = Math.min(j.done + j.chunk, j.size) - 1;
  const res = await source(e, j.url, j.done, end, j.etag);
  check(
    res.status === 206 &&
      res.headers.get("content-range") ===
        "bytes " + j.done + "-" + end + "/" + j.size &&
      res.headers.get("etag") === j.etag,
    "源文件变化或分片范围错误",
  );
  const parts: R2UploadedPart[] = JSON.parse(j.parts);
  const mp = e.BUCKET.resumeMultipartUpload(id, j.upload);
  parts.push(
    await stream(res, end - j.done + 1, (s) =>
      mp.uploadPart(parts.length + 1, s),
    ),
  );
  return next(
    "parts=?,done=?,state=?",
    JSON.stringify(parts),
    end + 1,
    end + 1 === j.size ? "merging" : "running",
  );
}
export async function consume(e: Env, m: Message) {
  const owner = crypto.randomUUID();
  const j = await sql(
    e,
    `UPDATE jobs SET owner=?,lease=?,updated=?,attempts=attempts+(lease>0) WHERE id=? AND step=? AND lease<=? AND state IN ${active} RETURNING *`,
    owner,
    now() + 930,
    now(),
    m.id,
    m.step,
    now(),
  ).first<Job>();
  if (!j) return;
  try {
    await transfer(e, j);
    if (j.upload && j.state === "running") return;
  } catch (err) {
    const retry = !(err instanceof Invalid) && j.attempts < +e.MAX_RETRIES;
    const result = await sql(
      e,
      `UPDATE jobs SET lease=0,owner=NULL,updated=?,attempts=attempts+1,error=?,state=? WHERE id=? AND owner=? AND state IN ${active}`,
      now(),
      err instanceof Invalid
        ? err.message
        : retry
          ? "连接中断，准备重试"
          : "网络或存储异常，重试次数已用完",
      retry ? j.state : "failed",
      j.id,
      owner,
    ).run();
    if (result.meta.changes && retry)
      return e.DOWNLOAD_QUEUE.send(m, {
        delaySeconds: Math.min(300, 5 * 2 ** j.attempts),
      });
    await sql(
      e,
      "UPDATE jobs SET lease=0,owner=NULL WHERE id=? AND owner=?",
      j.id,
      owner,
    ).run();
    await cleanup(e, j.id);
  }
  await pump(e);
}
export async function sweep(e: Env) {
  const t = now();
  await e.DB.batch([
    sql(
      e,
      "UPDATE jobs SET state='expired',nonce=NULL WHERE state='complete' AND expires<=?",
      t,
    ),
    sql(
      e,
      "UPDATE jobs SET state='failed',error='任务超时',updated=? WHERE (state IN ('running','merging') AND (updated<? OR (lease>0 AND lease<=? AND attempts>=?))) OR (state='waiting' AND created<?)",
      t,
      t - 3600,
      t,
      +e.MAX_RETRIES,
      t - 86400,
    ),
    sql(
      e,
      "DELETE FROM jobs WHERE state IN ('failed','cancelled') AND dirty=0 AND updated<?",
      t - 43200,
    ),
    sql(e, "DELETE FROM sessions WHERE end<=?", t),
    sql(e, "DELETE FROM limits WHERE end<=?", t),
  ]);
  const stale = await sql(
    e,
    `SELECT id,step FROM jobs WHERE state IN ${active} AND lease<=? AND updated<? LIMIT 5`,
    t,
    t - 240,
  ).all<Message>();
  for (const m of stale.results) await e.DOWNLOAD_QUEUE.send(m);
  const due = await sql(
    e,
    "SELECT id FROM jobs WHERE lease<=? AND (state IN ('deleting','expired') OR (state IN ('failed','cancelled') AND (dirty=1 OR lease>0))) LIMIT 7",
    t,
  ).all<{ id: string }>();
  for (const { id } of due.results)
    await cleanup(e, id).catch(() => console.warn("清理延后"));
  await pump(e);
}
