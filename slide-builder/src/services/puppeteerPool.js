// Пропозиція виправлення для slide-builder (сервер: /var/www/slides.flows.fineko.space/slide-builder/src/services/puppeteerPool.js). НЕ застосовано.
// Причина збою 16–17.12: старий код один раз запускає Chrome і зберігає `browser` назавжди. Коли Chrome помирає (під паралельними рендерами,
// сервер на межі пам'яті), `browser` лишається «живим» у змінній, і кожен newPage() віддає «Connection closed.» аж до перезапуску сервісу.
// Що змінено: (1) перевірка browser.connected + автоперезапуск Chrome, (2) подія disconnected скидає браузер, (3) один повтор рендера,
// якщо Chrome впав саме під час виклику, (4) не більше 2 рендерів одночасно (замість до 5), (5) --disable-dev-shm-usage.
const puppeteer = require("puppeteer");

let browser = null;
let launching = null;
const MAX_PAGES = Number(process.env.PUPPETEER_MAX_PAGES || 2);
let active = 0;
const waiters = [];

async function acquire() {
  if (active < MAX_PAGES) { active += 1; return; }
  await new Promise((resolve) => waiters.push(resolve));
}
function release() {
  const next = waiters.shift();
  if (next) next(); else active -= 1;
}

async function getBrowser() {
  if (browser && browser.connected) return browser;
  if (!launching) {
    launching = puppeteer.launch({
      headless: true,
      executablePath: process.env.CHROMIUM_PATH || undefined,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
    }).then((b) => {
      browser = b;
      b.on("disconnected", () => { if (browser === b) browser = null; });
      return b;
    }).finally(() => { launching = null; });
  }
  return launching;
}

async function renderOnce(html, { width, height }) {
  const b = await getBrowser();
  const page = await b.newPage();
  try {
    await page.setViewport({ width, height, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: "networkidle0", timeout: Number(process.env.PUPPETEER_TIMEOUT_MS || 30000) });
    return await page.screenshot({ type: "png" });
  } finally {
    // page.close() обов'язково, інакше при помилці лишається живий renderer-процес Chrome
    await page.close().catch(() => {});
  }
}

const BROWSER_DEAD = /Connection closed|Target closed|Session closed|browser has disconnected|Protocol error/i;

async function renderHtmlToPng(html, { width = 1080, height = 1350 } = {}) {
  await acquire();
  try {
    try {
      return await renderOnce(html, { width, height });
    } catch (e) {
      if (!BROWSER_DEAD.test(String(e && e.message))) throw e;
      // Chrome помер під час виклику: скидаємо його й пробуємо один раз на новому
      const dead = browser; browser = null;
      if (dead) await dead.close().catch(() => {});
      return await renderOnce(html, { width, height });
    }
  } finally {
    release();
  }
}

module.exports = { renderHtmlToPng };
