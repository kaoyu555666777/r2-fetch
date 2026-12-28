import { chromium } from "playwright-core";
import { runtime, password, origin } from "./runtime.mjs";
import assert from "node:assert/strict";
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN || "/usr/bin/chromium",
});
async function checkPage(overrides, protectedSite) {
  const { mf } = await runtime(overrides);
  try {
    const page = await browser.newPage({
      isMobile: true,
      hasTouch: true,
      viewport: { width: 360, height: 780 },
      permissions: ["clipboard-read", "clipboard-write"],
    });
    page.setDefaultTimeout(12000);
    await page.route("**/*", async (route) => {
      const r = route.request(),
        path = new URL(r.url()).pathname;
      if (!path.startsWith("/api/"))
        return route.fulfill({
          path: "dist" + (path === "/" ? "/index.html" : path),
        });
      const res = await mf.dispatchFetch(r.url(), {
        method: r.method(),
        headers: await r.allHeaders(),
        body: r.postData(),
      });
      await route.fulfill({
        status: res.status,
        headers: Object.fromEntries(res.headers),
        body: await res.text(),
      });
    });
    await page.goto(origin);
    if (protectedSite) {
      await page.fill("input[type=password]", password);
      await page.click("button.primary");
    } else {
      await page.waitForSelector("textarea");
      assert.equal(
        await page.locator("input[type=password], [title=退出登录]").count(),
        0,
      );
      assert(await page.getByText("免密管理").isVisible());
    }
    await page.fill("textarea", "https://cdn.example.com/sample");
    await page.click("button.primary");
    await page.waitForSelector(".file");
    for (const width of [320, 360, 412, 768, 1280]) {
      await page.setViewportSize({ width, height: 820 });
      assert(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        "overflow " + width,
      );
      if (width <= 412)
        assert(
          await page.evaluate(() =>
            [...document.querySelectorAll(".actions button")].every(
              (el) => el.offsetWidth >= 44 && el.offsetHeight >= 44,
            ),
          ),
        );
    }
    await page.setViewportSize({ width: 360, height: 780 });
    await page.click("[title=二维码]");
    await page.waitForSelector("dialog img");
    await page.click("[title=关闭]");
    await page.click("[title=删除]");
    await page.click("dialog button.red");
    await page.waitForSelector(".empty");
    if (protectedSite) {
      await page.click("[title=退出登录]");
      await page.waitForSelector("input[type=password]");
    }
    await page.close();
  } finally {
    await mf.dispose();
  }
}
try {
  await checkPage({}, true);
  await checkPage({ ADMIN_PASSWORD: undefined }, false);
  await checkPage({ ADMIN_PASSWORD: "" }, false);
  console.log(
    "已验证密码登录和退出、未配置及空密码直达主页、转存、五种视口、二维码和删除",
  );
} finally {
  await browser.close();
}
