<script setup lang="ts">
import { ref, computed, watch, onMounted } from "vue";
import {
  CloudDownload,
  Monitor,
  Sun,
  Moon,
  Settings,
  LogOut,
  Clipboard,
  ArrowRight,
  ChevronDown,
  HardDrive,
  Files,
  Activity,
  Search,
  ArrowDownWideNarrow,
  FolderOpen,
  File,
  FileArchive,
  FileImage,
  FileVideo,
  Copy,
  QrCode,
  Download,
  Trash2,
  RotateCw,
  Link2Off,
  X,
  ShieldCheck,
  LockKeyhole,
  Check,
  Clock3,
  Link2,
  RefreshCw,
} from "lucide-vue-next";
import QRCode from "qrcode";
interface Job {
  id: string;
  state: string;
  name: string;
  started: number;
  size: number;
  done: number;
  error: string;
  finished: number;
  expires: number;
  linkEnd: number;
  mime: string;
  reserved: number;
}
const themes = ["跟随系统", "浅色", "深色"],
  theme = ref(Number(localStorage.theme) || 0);
watch(
  theme,
  (v) => {
    localStorage.theme = v;
    document.documentElement.dataset.theme = String(v);
  },
  { immediate: true },
);
const states: Record<string, string> = {
  waiting: "等待中",
  running: "转存中",
  merging: "合并中",
  failed: "已失败",
  cancelled: "已取消",
  expired: "已过期",
  complete: "已完成",
};
const times = [600, 1800, 3600, 10800, 21600, 43200];
const jobs = ref<Job[]>([]),
  clock = ref(Date.now() / 1000),
  auth = ref<boolean>(),
  passwordRequired = ref(true),
  busy = ref(false),
  password = ref(""),
  input = ref(""),
  name = ref(""),
  ttl = ref(43200),
  capacity = ref(0),
  maximum = ref(0),
  retention = ref(0),
  toast = ref(""),
  error = ref(""),
  query = ref(""),
  sort = ref(0),
  selected = ref<string[]>([]),
  dialog = ref<HTMLDialogElement>(),
  modal = ref(""),
  qr = ref(""),
  target = ref<Job>(),
  removing = ref<string[]>([]);
let timer: number,
  offset = 0,
  initialized = false;
const active = (j: Job) => ["running", "merging", "waiting"].includes(j.state);
const tasks = computed(() => jobs.value.filter((j) => j.state !== "complete"));
const files = computed(() =>
  jobs.value.filter((j) => j.state === "complete" && j.expires > clock.value),
);
const shown = computed(() =>
  files.value
    .filter((j) => j.name.toLowerCase().includes(query.value.toLowerCase()))
    .sort(
      (a, b) =>
        [
          b.finished - a.finished,
          a.finished - b.finished,
          b.size - a.size,
          a.size - b.size,
        ][sort.value],
    ),
);
const used = computed(() => files.value.reduce((a, j) => a + j.size, 0));
const urls = computed(() => input.value.trim().split(/\s+/).filter(Boolean));
function bytes(n: number) {
  if (!n) return "0 B";
  const i = Math.min(3, Math.max(0, Math.floor(Math.log10(n) / 3)));
  return +(n / 1000 ** i).toFixed(2) + " " + ["B", "KB", "MB", "GB"][i];
}
function duration(n: number) {
  n = Math.ceil(n);
  return n <= 0
    ? "已过期"
    : n < 60
      ? n + " 秒"
      : n < 3600
        ? Math.floor(n / 60) + " 分钟"
        : Math.floor(n / 3600) + " 小时 " + Math.floor((n % 3600) / 60) + " 分";
}
function speed(j: Job) {
  return j.done / Math.max(1, clock.value - j.started);
}
function icon(j: Job) {
  return j.mime.startsWith("image")
    ? FileImage
    : j.mime.startsWith("video")
      ? FileVideo
      : /zip|rar|7z|gz/i.test(j.name)
        ? FileArchive
        : File;
}
function notify(s: string) {
  toast.value = s;
  clearTimeout(timer);
  timer = window.setTimeout(() => (toast.value = ""), 4200);
}
async function api(path: string, data?: unknown) {
  const r = await fetch(
    "/api/" + path,
    data === undefined
      ? {}
      : {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-R2-Fetch": "1" },
          body: JSON.stringify(data),
        },
  );
  if (r.status === 401) {
    auth.value = false;
    jobs.value = [];
    dialog.value?.close();
  }
  const v = (await r.json()) as any;
  if (!r.ok) throw Error(v.error || "请求失败");
  return v;
}
let generation = 0;
async function refresh() {
  const current = ++generation;
  try {
    const v = await api("jobs");
    if (current !== generation) return;
    jobs.value = v.jobs;
    passwordRequired.value = v.passwordRequired;
    auth.value = true;
    capacity.value = v.capacity;
    maximum.value = v.maximum;
    retention.value = v.ttl;
    offset = v.time - Date.now() / 1000;
    clock.value = v.time;
    if (!initialized) {
      ttl.value = v.linkTTL;
      initialized = true;
    }
    error.value = "";
  } catch (e) {
    if (auth.value !== false) error.value = "加载失败，请检查网络后重试";
  }
}
async function run(fn: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true;
  try {
    await fn();
    if (auth.value !== false) await refresh();
  } catch (e) {
    dialog.value?.close();
    notify((e as Error).message);
  } finally {
    busy.value = false;
  }
}
onMounted(async () => {
  await refresh();
  setInterval(() => (clock.value = Date.now() / 1000 + offset), 1000);
  async function poll() {
    if (!document.hidden && auth.value && !busy.value) await refresh();
    setTimeout(poll, tasks.value.some(active) ? 2500 : 30000);
  }
  setTimeout(poll, 2500);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && auth.value) refresh();
  });
});
function login() {
  run(async () => {
    await api("login", { password: password.value });
    password.value = "";
    auth.value = true;
  });
}
function logout() {
  run(async () => {
    await api("logout", {});
    generation++;
    auth.value = false;
    jobs.value = [];
    input.value = "";
    selected.value = [];
    name.value = "";
    qr.value = "";
  });
}
async function paste() {
  try {
    input.value = [input.value, await navigator.clipboard.readText()]
      .filter(Boolean)
      .join("\n");
  } catch {
    notify("请长按输入框手动粘贴");
  }
}
function submit() {
  run(async () => {
    const v = await api("jobs", {
      urls: urls.value,
      name: name.value,
      ttl: ttl.value,
    });
    notify(v.errors.join("；") || "已加入转存队列");
    if (!v.errors.length) {
      input.value = "";
      name.value = "";
    }
    setTimeout(refresh, 2500);
  });
}
function open(title: string, j?: Job) {
  modal.value = title;
  target.value = j;
  dialog.value?.showModal();
}
function remove(ids: string[]) {
  removing.value = ids;
  open("确认删除");
}
function action(j: Job, a: string) {
  run(async () => {
    const v = await api(
      "jobs/" +
        j.id +
        "/" +
        (["copy", "qr", "download"].includes(a) ? "link" : a),
      { ttl: ttl.value },
    );
    if (a === "copy") {
      await navigator.clipboard.writeText(v.url);
      notify("已复制下载链接");
    } else if (a === "qr") {
      qr.value = await QRCode.toDataURL(v.url, { width: 340, margin: 2 });
      open("扫码下载", j);
    } else if (a === "download") location.assign(v.url);
    else {
      dialog.value?.close();
      notify(a === "renew" ? "新链接已生成，旧链接已失效" : "操作成功");
    }
  });
}
function confirmDelete() {
  run(async () => {
    for (const id of removing.value) await api("jobs/" + id + "/delete", {});
    selected.value = [];
    dialog.value?.close();
    notify("已删除");
  });
}
</script>
<template>
  <header>
    <div class="wrap flex items-center gap-2">
      <span class="brand"><CloudDownload /></span
      ><b class="text-xl tracking-tight">R2 Fetch</b>
      <div class="grow"></div>
      <button
        :title="'主题：' + themes[theme]"
        @click="
          theme = (theme + 1) % 3;
          notify(themes[theme]);
        "
      >
        <component :is="[Monitor, Sun, Moon][theme]" />
      </button>
      <template v-if="auth"
        ><button title="设置" @click="open('转存设置')"><Settings /></button
        ><button v-if="passwordRequired" title="退出登录" @click="logout">
          <LogOut /></button
      ></template>
    </div>
  </header>
  <main class="wrap">
    <p v-if="error" class="danger">
      {{ error }} <button @click="refresh"><RefreshCw />重新加载</button>
    </p>
    <p v-else-if="auth === undefined" class="empty">正在加载…</p>
    <form v-if="auth === false" class="panel login" @submit.prevent="login">
      <div class="brand"><CloudDownload /></div>
      <h1>登录 R2 Fetch</h1>
      <p>输入管理密码，访问你的云端文件。</p>
      <label
        >管理密码<input
          v-model="password"
          type="password"
          autocomplete="current-password"
          required
          placeholder="请输入管理密码"
      /></label>
      <button class="primary w-full" :disabled="busy">
        <LockKeyhole />{{ busy ? "登录中…" : "登录" }}
      </button>
    </form>
    <template v-if="auth">
      <div class="flex items-center justify-between mb-5">
        <h1>云端转存</h1>
        <small v-if="passwordRequired" class="flex items-center gap-1"
          ><ShieldCheck />私有存储</small
        >
        <small v-else class="danger">免密管理</small>
      </div>
      <p v-if="!passwordRequired" class="danger mb-4">
        当前未设置管理密码，所有能访问此页面的人都可以转存、下载和删除文件。
      </p>
      <form class="panel composer" @submit.prevent="submit">
        <div class="entry">
          <Link2 /><textarea
            v-model="input"
            rows="2"
            placeholder="输入 HTTP / HTTPS 下载链接，每行一个"
            aria-label="下载链接"
            required
          ></textarea
          ><button type="button" @click="paste"><Clipboard />粘贴</button>
        </div>
        <div class="flex gap-2 items-start justify-between mt-4 flex-wrap">
          <details class="grow">
            <summary>高级设置 <ChevronDown /></summary>
            <div class="grid sm:grid-cols-2 gap-3 mt-3">
              <label
                >文件名（单链接）<input
                  v-model="name"
                  :disabled="urls.length > 1"
                  placeholder="自动识别" /></label
              ><label
                >链接有效期<select v-model="ttl">
                  <option v-for="n in times" :value="n">
                    {{ n < 3600 ? n / 60 + " 分钟" : n / 3600 + " 小时" }}
                  </option>
                </select></label
              >
            </div>
          </details>
          <button class="primary" :disabled="busy || !urls.length">
            开始转存 {{ urls.length > 1 ? "(" + urls.length + ")" : "" }}
            <ArrowRight />
          </button>
        </div>
      </form>
      <section class="stats panel grid grid-cols-3">
        <div>
          <p><HardDrive />存储用量</p>
          <strong>{{ bytes(used) }}</strong><small>
            / {{ bytes(capacity) }}</small
          >
        </div>
        <div>
          <p><Files />文件总数</p>
          <strong>{{ files.length }}</strong>
        </div>
        <div>
          <p><Activity />正在转存</p>
          <strong>{{
            tasks.filter((j) => ["running", "merging"].includes(j.state)).length
          }}</strong>
        </div>
      </section>
      <section v-if="tasks.length">
        <h2>转存任务</h2>
        <div class="panel">
          <article v-for="j in tasks" :key="j.id">
            <div class="grow min-w-0">
              <div class="flex gap-2">
                <b class="truncate">{{ j.name }}</b><small class="shrink-0">{{
                  states[j.state]
                }}</small>
              </div>
              <template v-if="active(j)"
                ><progress v-if="j.size" :value="j.done" :max="j.size" />
                <p>
                  {{ bytes(j.done) }} /
                  {{
                    j.size
                      ? bytes(j.size) +
                        " · " +
                        Math.floor((100 * j.done) / j.size) +
                        "%"
                      : "大小未知"
                  }}
                  <span v-if="j.done && j.state === 'running'">
                    · {{ bytes(speed(j)) }}/秒 · 预计剩余
                    {{ duration((j.size - j.done) / speed(j)) }}</span
                  >
                </p></template
              >
              <p v-if="j.error" class="danger">{{ j.error }}</p>
            </div>
            <button v-if="active(j)" title="取消" @click="action(j, 'cancel')">
              <X />取消
            </button>
            <template v-else
              ><button v-if="j.state !== 'expired'" @click="action(j, 'retry')">
                <RotateCw />重试</button
              ><button title="移除" @click="remove([j.id])"><Trash2 /></button
            ></template>
          </article>
        </div>
      </section>
      <section>
        <div class="toolbar">
          <h2 class="grow">我的文件</h2>
          <div class="flex gap-2">
            <label class="search"
              ><Search /><input v-model="query" placeholder="搜索文件" /></label
            ><label class="search"
              ><ArrowDownWideNarrow /><select v-model="sort" aria-label="排序">
                <option
                  v-for="(s, i) in [
                    '最新优先',
                    '最早优先',
                    '最大优先',
                    '最小优先',
                  ]"
                  :value="i"
                >
                  {{ s }}
                </option>
              </select></label
            >
          </div>
        </div>
        <div class="panel">
          <div v-if="!shown.length" class="empty">
            <FolderOpen /><b>{{ query ? "未找到相关文件" : "暂无文件" }}</b>
            <p>
              {{ query ? "试试其他关键词" : "转存完成后，文件会出现在这里" }}
            </p>
          </div>
          <article class="file" v-for="j in shown" :key="j.id">
            <input
              type="checkbox"
              :aria-label="'选择 ' + j.name"
              v-model="selected"
              :value="j.id"
            /><span class="tile"><component :is="icon(j)" /></span>
            <div class="grow min-w-0">
              <b class="block truncate" :title="j.name">{{ j.name }}</b>
              <p>
                {{ bytes(j.size) }} ·
                {{ new Date(j.finished * 1000).toLocaleString("zh-CN") }}
              </p>
            </div>
            <div class="expiry">
              <span v-if="!(j.linkEnd > clock)" class="danger">链接失效</span
              ><Clock3 />{{ duration(j.expires - clock) }}后删除
            </div>
            <div class="actions">
              <button
                title="复制链接"
                :disabled="!(j.linkEnd > clock)"
                @click="action(j, 'copy')"
              >
                <Copy /></button
              ><button
                title="二维码"
                :disabled="!(j.linkEnd > clock)"
                @click="action(j, 'qr')"
              >
                <QrCode /></button
              ><button
                title="下载"
                :disabled="!(j.linkEnd > clock)"
                @click="action(j, 'download')"
              >
                <Download />
              </button>
              <button title="重新生成链接" @click="open('重新生成链接', j)">
                <RotateCw /></button
              ><button
                title="撤销链接"
                :disabled="!(j.linkEnd > clock)"
                @click="action(j, 'revoke')"
              >
                <Link2Off /></button
              ><button title="删除" @click="remove([j.id])"><Trash2 /></button>
            </div>
          </article>
        </div>
        <div v-if="files.length" class="flex justify-between mt-2">
          <button :disabled="!selected.length" @click="remove(selected)">
            删除所选（{{ selected.length }}）</button
          ><button class="danger" @click="remove(files.map((j) => j.id))">
            清空全部文件
          </button>
        </div>
      </section>
      <footer>
        单文件上限 {{ bytes(maximum) }} · 转存完成后保留
        {{ duration(retention) }}
      </footer>
    </template>
  </main>
  <dialog ref="dialog" class="panel">
    <div class="flex justify-between items-center">
      <h2>{{ modal }}</h2>
      <button title="关闭" @click="dialog?.close()"><X /></button>
    </div>
    <template v-if="modal === '确认删除'"
      ><p>
        将永久删除
        {{ removing.length }} 项，所有相关链接立即失效。此操作无法撤销。
      </p>
      <button class="primary red" :disabled="busy" @click="confirmDelete">
        确认删除
      </button></template
    >
    <template v-else-if="modal === '扫码下载'"
      ><img :src="qr" alt="下载二维码" />
      <p class="truncate">{{ target?.name }}</p></template
    >
    <template v-else
      ><label
        >链接有效期<select v-model="ttl">
          <option v-for="n in times" :value="n">
            {{ n < 3600 ? n / 60 + " 分钟" : n / 3600 + " 小时" }}
          </option>
        </select></label
      >
      <p>
        链接最长有效至文件删除。{{
          target
            ? "重新生成后，旧链接会立即失效。"
            : "此设置适用于本次页面后续提交的任务。"
        }}
      </p>
      <button
        class="primary"
        @click="target ? action(target, 'renew') : dialog?.close()"
      >
        <Check />{{ target ? "重新生成" : "完成" }}
      </button></template
    >
  </dialog>
  <div class="toast" role="status" v-if="toast">{{ toast }}</div>
</template>
