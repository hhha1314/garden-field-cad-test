/* GardenFieldCAD Service Worker（V1.3）
 * 构建时由 vite.config.ts 的 sw 插件注入版本号与预缓存清单（本文件里的两个占位符）。
 * 规则：
 *  - 只缓存应用静态资源（HTML / JS / CSS / 图标 / manifest）；用户数据（项目 / 照片 / 标注）只在 IndexedDB，绝不放入 Cache；
 *  - 缓存版本化：gfc-app-<VERSION>；
 *  - 更新流程：install 只做预缓存（不 skipWaiting）→ 新 SW 处于 waiting → 页面提示「发现新版本」→
 *    用户点「立即刷新」发 SKIP_WAITING 消息 → activate 清旧、接管 → 页面收到 controllerchange 后自身刷新；
 *  - activate 清理：gfc-app-* 里只保留「上一代」一个缓存（供仍打开的旧页面取旧动态分包），其余删除；
 *    并清理已知旧版缓存 garden-field-cad-v1；绝不触碰 IndexedDB 与其他应用的缓存。
 *  - fetch：导航 → 当前版本缓存的 index.html；静态资源 → 当前版本缓存 → 上一代缓存 → 网络（写回当前版本缓存）。
 */
const VERSION = "8f9aadabcf";
const CACHE_PREFIX = 'gfc-app-';
const CACHE = CACHE_PREFIX + VERSION;
/** 明确属于 GardenFieldCAD 的旧版缓存（只清理这些名字，不做通配。） */
const LEGACY_CACHES = ['garden-field-cad-v1'];
/** 每个 gfc-app-* 缓存里的元信息键（创建时间用于判断"上一代"）。 */
const META_KEY = '__gfc_meta__';
const PRECACHE = [
  "./",
  "./index.html",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
  "./assets/index-FlqSV3wd.css",
  "./assets/index-D65cxBkI.js",
  "./assets/pdf-s5KqeYDV.js"
];

function readMeta(cacheName) {
  return caches
    .open(cacheName)
    .then((cache) => cache.match(META_KEY))
    .then((res) => (res ? res.json() : null))
    .then((data) => (data && typeof data.createdAt === 'number' ? data.createdAt : 0))
    .catch(() => 0);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      const failures = [];
      await Promise.all(
        PRECACHE.map(async (url) => {
          try {
            const res = await fetch(new Request(url, { cache: 'reload' }));
            if (!res || !res.ok) throw new Error('HTTP ' + (res ? res.status : '0'));
            await cache.put(url, res);
          } catch (err) {
            failures.push(url + '（' + (err && err.message ? err.message : String(err)) + '）');
          }
        }),
      );
      if (failures.length > 0) {
        // 不伪装成功：清理半成品缓存，并抛出明确诊断信息（安装失败 → 旧 SW 继续生效 / 无 SW）
        try {
          await caches.delete(CACHE);
        } catch (e) {
          /* ignore */
        }
        throw new Error(
          '[GFC-SW ' + VERSION + '] 预缓存失败 ' + failures.length + '/' + PRECACHE.length + '：' + failures.join('；'),
        );
      }
      await cache.put(
        META_KEY,
        new Response(JSON.stringify({ version: VERSION, createdAt: Date.now() }), {
          headers: { 'Content-Type': 'application/json' },
        }),
      );
      // 不立即接管：等页面提示后由用户点击「立即刷新」再切换（首次安装时无旧 SW，浏览器会自动激活）
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      const appCaches = keys.filter((k) => k.indexOf(CACHE_PREFIX) === 0 && k !== CACHE);
      // 找出"上一代"（createdAt 最新的一个），只保留它；其余 gfc-app-* 删除
      let previous = null;
      let previousAt = -1;
      for (const name of appCaches) {
        const at = await readMeta(name);
        if (at > previousAt) {
          previousAt = at;
          previous = name;
        }
      }
      const toDelete = appCaches.filter((k) => k !== previous);
      for (const legacy of LEGACY_CACHES) {
        if (keys.indexOf(legacy) >= 0 && toDelete.indexOf(legacy) < 0) toDelete.push(legacy);
      }
      await Promise.all(toDelete.map((k) => caches.delete(k)));
      await self.clients.claim();
    })(),
  );
});

/** 查找静态资源：当前版本缓存 → 上一代 gfc-app-* 缓存（旧页面旧 hash 资源）→ undefined */
async function matchAppAsset(req) {
  const current = await caches.open(CACHE);
  const hit = await current.match(req);
  if (hit) return hit;
  const others = (await caches.keys()).filter((k) => k.indexOf(CACHE_PREFIX) === 0 && k !== CACHE);
  for (const name of others) {
    const old = await caches.open(name);
    const res = await old.match(req);
    if (res) return res;
  }
  return undefined;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 导航请求：当前版本缓存的 index.html（离线可打开）；缓存没有才走网络
  if (req.mode === 'navigate') {
    event.respondWith(
      (async () => {
        const cache = await caches.open(CACHE);
        const cached = await cache.match('./index.html');
        if (cached) return cached;
        try {
          return await fetch(req);
        } catch (err) {
          return new Response('当前离线，且应用壳尚未缓存。请在有网络时成功打开一次后再离线使用。', {
            status: 503,
            headers: { 'Content-Type': 'text/plain; charset=utf-8' },
          });
        }
      })(),
    );
    return;
  }

  // 其余同源静态资源：当前缓存 → 上一代缓存 → 网络（写回当前版本缓存）
  event.respondWith(
    (async () => {
      const cached = await matchAppAsset(req);
      if (cached) return cached;
      try {
        const res = await fetch(req);
        if (res && res.status === 200) {
          const cache = await caches.open(CACHE);
          cache.put(req, res.clone());
        }
        return res;
      } catch (err) {
        return new Response('', { status: 504, statusText: 'offline' });
      }
    })(),
  );
});

// 页面请求切换（用户点击「立即刷新」后发送）；也支持查询 SW 版本
self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type === 'SKIP_WAITING') self.skipWaiting();
  if (data.type === 'GET_VERSION' && event.source) {
    event.source.postMessage({ type: 'VERSION', version: VERSION });
  }
});
