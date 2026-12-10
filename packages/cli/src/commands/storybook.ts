import { createReadStream } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { InvalidArgumentError } from "commander";
import type { Browser, BrowserContext, Page, Route } from "playwright";
import { mapConcurrent } from "../map-concurrent";
import { ENV } from "../reference";
import { metadataFile, type Shard } from "../upload";
import { parseShard, type UploadCommandOptions, uploadCommand } from "./upload";

const CAPTURE_CONCURRENCY = 4;
const STORY_TIMEOUT_MS = 15_000;
const PARAMETERS_TIMEOUT_MS = 60_000;
const VIEWPORT_HEIGHT = 720;
const SETTLE_TIMEOUT_MS = 10_000;
const STABLE_SCREENSHOT_WAITS_MS = [0, 100, 250, 500, 1000];
const QUIET_REQUESTS_MS = 500;
const PAGE_HELPERS = `(() => {
  const now = Date.now.bind(Date);
  const wait = setTimeout.bind(globalThis);
  let pending = 0;
  let lastActivity = 0;
  const start = () => {
    pending++;
    lastActivity = now();
  };
  const end = () => {
    pending--;
    lastActivity = now();
  };
  const fetch = globalThis.fetch;
  globalThis.fetch = function (...args) {
    start();
    return fetch.apply(this, args).finally(end);
  };
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    start();
    this.addEventListener("loadend", end, { once: true });
    return send.apply(this, args);
  };
  const NativeWorker = globalThis.Worker;
  if (NativeWorker !== undefined) {
    globalThis.Worker = class extends NativeWorker {
      #waiting = 0;
      constructor(...args) {
        super(...args);
        this.addEventListener("message", () => {
          if (this.#waiting > 0) {
            this.#waiting--;
            end();
          }
        });
        this.addEventListener("error", () => this.#settle());
      }
      postMessage(...args) {
        this.#waiting++;
        start();
        return super.postMessage(...args);
      }
      terminate() {
        this.#settle();
        return super.terminate();
      }
      #settle() {
        while (this.#waiting > 0) {
          this.#waiting--;
          end();
        }
      }
    };
  }
  const loadEagerly = (element) => {
    if (element.loading === "lazy") {
      element.loading = "eager";
    }
  };
  new MutationObserver((records) => {
    for (const record of records) {
      loadEagerly(record.target);
      for (const node of record.addedNodes) {
        if (node instanceof Element) {
          loadEagerly(node);
          node.querySelectorAll("[loading=lazy]").forEach(loadEagerly);
        }
      }
    }
  }).observe(document, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["loading"],
  });
  globalThis.__stateofpixelTimeout = (ms) => new Promise((resolve) => wait(resolve, ms));
  globalThis.__stateofpixelRequestsSettled = (quietMs, timeoutMs) =>
    new Promise((resolve) => {
      const deadline = now() + timeoutMs;
      const check = () => {
        const quiet = pending === 0 && now() - lastActivity >= quietMs;
        if (quiet || now() > deadline) {
          resolve();
        } else {
          wait(check, 50);
        }
      };
      check();
    });
})()`;
const FREEZE_SVG_STYLE =
  "<style>*,*::before,*::after{animation:none!important;transition:none!important}</style>";
const SVG_ANIMATION_ELEMENTS =
  /<(animate|animateTransform|animateMotion|animateColor|set)\b[^>]*?(\/>|>[\s\S]*?<\/\1>)/g;
const FREEZE_MEDIA = `(async () => {
  for (const svg of document.querySelectorAll("svg")) {
    svg.pauseAnimations();
    svg.setCurrentTime(0);
  }
  for (const video of document.querySelectorAll("video")) {
    video.pause();
    video.currentTime = 0;
  }
  const gifs = Array.from(document.images).filter((image) => /\\.gif(\\?|#|$)/i.test(image.currentSrc));
  await Promise.all(gifs.map(async (image) => {
    try {
      const frame = await createImageBitmap(await (await fetch(image.currentSrc)).blob());
      const canvas = document.createElement("canvas");
      canvas.width = frame.width;
      canvas.height = frame.height;
      canvas.getContext("2d").drawImage(frame, 0, 0);
      image.srcset = "";
      image.src = canvas.toDataURL();
      await image.decode();
    } catch {}
  }));
})()`;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

export type StorybookCommandOptions = UploadCommandOptions & {
  viewports: number[];
  include?: string;
  exclude?: string;
  tag?: string;
  globals?: string;
  chromatic: boolean;
  waitForSelector: string;
  delay: number;
  deviceScaleFactor: number;
  reuseContexts: boolean;
};

export type ChromaticParameters = {
  disable?: boolean;
  disableSnapshot?: boolean;
  delay?: number;
  viewports?: number[];
  modes?: Record<string, Record<string, unknown>>;
};

export type Story = {
  id: string;
  title: string;
  name: string;
  importPath?: string;
  tags?: string[];
  chromatic?: ChromaticParameters;
  namedViewports?: Record<string, number>;
};

export type Capture = {
  story: Story;
  name: string;
  width: number;
  globals?: string;
  delay: number;
};

type Storybook = { browser: Browser; baseUrl: string };

type PreviewStore = {
  cacheAllCSFFiles(): Promise<void>;
  extract(): Record<
    string,
    { id: string; tags?: string[]; parameters?: Record<string, unknown> }
  >;
};

type StorybookWindow = {
  __STORYBOOK_PREVIEW__?: {
    storyStoreValue?: PreviewStore;
    storyStore?: PreviewStore;
    currentRender?: { phase?: string };
  };
};

export async function storybookCommand(
  staticDir: string,
  options: StorybookCommandOptions,
): Promise<void> {
  const shard = options.shard ?? parseShard(process.env[ENV.shard] ?? "1/1");
  if (shard.total === null) {
    throw new Error(
      "storybook does not split stories with --shard auto. Use --shard i/n, like --shard 2/4.",
    );
  }
  const indexedStories = await readStories(staticDir);
  const outDir = await mkdtemp(path.join(tmpdir(), "stateofpixel-storybook-"));
  try {
    const failed = await withStorybook(
      staticDir,
      async (storybook) => {
        const stories = shardStories(
          filterStories(
            options.chromatic
              ? (
                  await readChromaticParameters(storybook, indexedStories)
                ).filter(isCapturedByChromatic)
              : indexedStories,
            options.include,
            options.exclude,
            options.tag,
          ),
          shard,
        );
        if (stories.length === 0) {
          throw new Error(`No stories found in ${staticDir}/index.json.`);
        }
        const captures = planCaptures(stories, options);
        const notRendered = await captureStories(
          storybook,
          outDir,
          captures,
          options.waitForSelector,
          options.deviceScaleFactor,
          options.reuseContexts,
        );
        console.log(
          `stateofpixel  captured ${captures.length - notRendered.length} screenshots from ${stories.length} stories`,
        );
        return notRendered;
      },
      options.reuseContexts,
    );
    if (failed.length > 0) {
      throw new Error(`Stories that did not render:\n  ${failed.join("\n  ")}`);
    }
    await uploadCommand(outDir, { ...options, shard });
  } finally {
    await rm(outDir, { recursive: true, force: true });
  }
}

async function readStories(staticDir: string): Promise<Story[]> {
  const text = await readFile(path.join(staticDir, "index.json"), "utf8").catch(
    () => {
      throw new Error(
        `No index.json in ${staticDir}. Run storybook build first, Storybook 7 or newer.`,
      );
    },
  );
  const index = JSON.parse(text) as {
    entries?: Record<string, Story & { type?: string }>;
  };
  return Object.values(index.entries ?? {})
    .filter((entry) => entry.type === "story")
    .map(({ id, title, name, importPath, tags }) => ({
      id,
      title,
      name,
      importPath,
      tags,
    }));
}

export function filterStories(
  stories: Story[],
  include: string | undefined,
  exclude: string | undefined,
  tag?: string,
): Story[] {
  const includes = include === undefined ? null : globToRegExp(include);
  const excludes = exclude === undefined ? null : globToRegExp(exclude);
  return stories.filter((story) => {
    const name = `${story.title}/${story.name}`;
    return (
      (includes === null || includes.test(name)) &&
      (excludes === null || !excludes.test(name)) &&
      (tag === undefined || (story.tags ?? []).includes(tag))
    );
  });
}

export function shardStories(stories: Story[], shard: Shard): Story[] {
  const { index, total } = shard;
  if (index === null || total === null) {
    return stories;
  }
  return stories.filter((_, position) => position % total === index - 1);
}

function globToRegExp(glob: string): RegExp {
  const source = glob
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((text) => text.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${source}$`);
}

export function storySnapshotName(story: Story, width: number): string {
  return `${story.title}/${story.name} [chromium ${width}]`;
}

export function storyUrl(
  baseUrl: string,
  story: Story,
  globals: string | undefined,
): string {
  const url = `${baseUrl}/iframe.html?id=${encodeURIComponent(story.id)}&viewMode=story`;
  return globals === undefined
    ? url
    : `${url}&globals=${encodeURIComponent(globals)}`;
}

export function isCapturedByChromatic(story: Story): boolean {
  return (
    story.chromatic?.disable !== true &&
    story.chromatic?.disableSnapshot !== true
  );
}

export function planCaptures(
  stories: Story[],
  options: Pick<
    StorybookCommandOptions,
    "viewports" | "globals" | "chromatic" | "delay"
  >,
): Capture[] {
  const defaultWidth = options.viewports[0] as number;
  return stories.flatMap((story) => {
    const chromatic = options.chromatic ? story.chromatic : undefined;
    const delay = chromatic?.delay ?? options.delay;
    const modes = Object.entries(chromatic?.modes ?? {}).filter(
      ([, mode]) => mode.disable !== true,
    );
    if (modes.length > 0) {
      return modes.map(([modeName, { viewport, ...modeGlobals }]) => {
        const label = `${story.title}/${story.name}: mode "${modeName}"`;
        return {
          story,
          name: `${story.title}/${story.name} [chromium ${modeName}]`,
          width:
            viewport === undefined
              ? defaultWidth
              : modeWidth(label, story, viewport),
          globals: mergeGlobals(label, options.globals, modeGlobals),
          delay,
        };
      });
    }
    return (chromatic?.viewports ?? options.viewports).map((width) => ({
      story,
      name: storySnapshotName(story, width),
      width,
      globals: options.globals,
      delay,
    }));
  });
}

function modeWidth(label: string, story: Story, viewport: unknown): number {
  const width =
    typeof viewport === "number"
      ? viewport
      : typeof viewport === "string"
        ? story.namedViewports?.[viewport]
        : undefined;
  if (width === undefined || !Number.isInteger(width) || width < 1) {
    throw new Error(
      `${label} has viewport ${JSON.stringify(viewport)}, which is not a width in pixels.`,
    );
  }
  return width;
}

function mergeGlobals(
  label: string,
  flagGlobals: string | undefined,
  modeGlobals: Record<string, unknown>,
): string | undefined {
  const globals = new Map(
    (flagGlobals?.split(";") ?? []).map((pair) => {
      const [key = "", value = ""] = pair.split(":");
      return [key, value];
    }),
  );
  for (const [key, value] of Object.entries(modeGlobals)) {
    if (key === "disable" || key === "a11y") {
      continue;
    }
    if (typeof value === "boolean") {
      globals.set(key, `!${value}`);
    } else if (typeof value === "string" || typeof value === "number") {
      globals.set(key, String(value));
    } else {
      throw new Error(
        `${label} sets ${key} to a value the CLI cannot pass to Storybook.`,
      );
    }
  }
  return globals.size === 0
    ? undefined
    : [...globals].map(([key, value]) => `${key}:${value}`).join(";");
}

async function withStorybook<T>(
  staticDir: string,
  run: (storybook: Storybook) => Promise<T>,
  freezeSvgsOnServer: boolean,
): Promise<T> {
  const { chromium } = await import("playwright").catch(() => {
    throw new Error(
      "stateofpixel storybook needs Playwright. Run npm install -D playwright, then npx playwright install chromium.",
    );
  });
  const server = await serveStatic(staticDir, freezeSvgsOnServer);
  const browser = await chromium.launch({
    args: ["--disable-lcd-text", "--disable-partial-raster"],
  });
  try {
    return await run({
      browser,
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    });
  } finally {
    await browser.close();
    server.close();
  }
}

async function readChromaticParameters(
  storybook: Storybook,
  stories: Story[],
): Promise<Story[]> {
  const page = await storybook.browser.newPage();
  try {
    await page.goto(`${storybook.baseUrl}/iframe.html`, {
      timeout: PARAMETERS_TIMEOUT_MS,
    });
    await page.waitForFunction(
      () => {
        const preview = (globalThis as StorybookWindow).__STORYBOOK_PREVIEW__;
        try {
          const store = preview?.storyStoreValue ?? preview?.storyStore;
          return typeof store?.extract === "function";
        } catch {
          return false;
        }
      },
      undefined,
      { timeout: PARAMETERS_TIMEOUT_MS },
    );
    const text = await page.evaluate(async () => {
      const preview = (globalThis as StorybookWindow).__STORYBOOK_PREVIEW__;
      const store = (preview?.storyStoreValue ??
        preview?.storyStore) as PreviewStore;
      await store.cacheAllCSFFiles();
      return JSON.stringify(
        Object.values(store.extract()).map(({ id, tags, parameters }) => {
          const viewport = parameters?.viewport as
            | {
                viewports?: Record<string, { styles?: { width?: string } }>;
                options?: Record<string, { styles?: { width?: string } }>;
              }
            | undefined;
          const namedViewports: Record<string, number> = {};
          for (const [name, value] of Object.entries(
            viewport?.viewports ?? viewport?.options ?? {},
          )) {
            const width = /^(\d+)px$/.exec(value?.styles?.width ?? "")?.[1];
            if (width !== undefined) {
              namedViewports[name] = Number(width);
            }
          }
          return { id, tags, chromatic: parameters?.chromatic, namedViewports };
        }),
      );
    });
    const parameters = new Map(
      (JSON.parse(text) as Story[]).map((entry) => [entry.id, entry]),
    );
    return stories.map((story) => {
      const entry = parameters.get(story.id);
      return entry === undefined
        ? story
        : {
            ...story,
            tags: entry.tags,
            chromatic: entry.chromatic,
            namedViewports: entry.namedViewports,
          };
    });
  } catch (error) {
    throw new Error(
      `Could not read story parameters from ${storybook.baseUrl}/iframe.html: ${error instanceof Error ? error.message : error}`,
    );
  } finally {
    await page.close();
  }
}

async function captureStories(
  storybook: Storybook,
  outDir: string,
  captures: Capture[],
  waitForSelector: string,
  deviceScaleFactor: number,
  reuseContexts: boolean,
): Promise<string[]> {
  const failed: string[] = [];
  const idleContexts = new Map<number, BrowserContext[]>();
  const openContext = async (width: number): Promise<BrowserContext> => {
    const context = await storybook.browser.newContext({
      viewport: { width, height: VIEWPORT_HEIGHT },
      deviceScaleFactor,
      reducedMotion: "reduce",
    });
    if (!reuseContexts) {
      await context.route(
        (url) => url.pathname.endsWith(".svg"),
        freezeSvgAnimations,
      );
    }
    await context.addInitScript(PAGE_HELPERS);
    return context;
  };
  try {
    await mapConcurrent(
      captures,
      CAPTURE_CONCURRENCY,
      async ({ story, name, width, globals, delay }) => {
        const file = path.join(outDir, `${name}.png`);
        let context: BrowserContext | undefined;
        let reusable = false;
        try {
          context =
            idleContexts.get(width)?.pop() ?? (await openContext(width));
          const page = await context.newPage();
          await page.goto(storyUrl(storybook.baseUrl, story, globals), {
            timeout: STORY_TIMEOUT_MS,
          });
          await page.waitForSelector(waitForSelector, {
            timeout: STORY_TIMEOUT_MS,
          });
          await waitForRender(page);
          await page.evaluate("document.fonts.ready");
          await waitForResources(page);
          await page.evaluate(FREEZE_MEDIA);
          if (delay > 0) {
            await page.waitForTimeout(delay);
          }
          const { screenshot, stable } = await stableScreenshot(page);
          if (!stable) {
            console.warn(
              `stateofpixel  ${name} kept changing, uploading its last screenshot`,
            );
          }
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, screenshot);
          await writeFile(
            metadataFile(file),
            JSON.stringify({
              browser: "chromium",
              viewport: width,
              storyId: story.id,
              importPath: story.importPath,
            }),
          );
          reusable = reuseContexts && (await resetContext(context, page));
        } catch (error) {
          const reason = (
            error instanceof Error ? error.message : String(error)
          ).split("\n")[0];
          failed.push(`${name}: ${reason}`);
        } finally {
          if (context !== undefined && reusable) {
            idleContexts.set(width, [
              ...(idleContexts.get(width) ?? []),
              context,
            ]);
          } else {
            await context?.close().catch(() => undefined);
          }
        }
      },
    );
  } finally {
    await Promise.all(
      [...idleContexts.values()]
        .flat()
        .map((context) => context.close().catch(() => undefined)),
    );
  }
  return failed;
}

/**
 * Leaves a context as a story found it: no cookies, local or session storage,
 * IndexedDB, service workers or Cache Storage. The HTTP cache stays, so the
 * next story skips fetching and compiling what Storybook shares between
 * stories. Returns false when the reset did not complete, so the caller closes
 * the context instead of reusing it.
 */
async function resetContext(
  context: BrowserContext,
  page: Page,
): Promise<boolean> {
  try {
    const session = await context.newCDPSession(page);
    await session.send("Storage.clearDataForOrigin", {
      origin: new URL(page.url()).origin,
      storageTypes: "all",
    });
    await session.detach();
    await context.clearCookies();
    await page.close();
    return context.pages().length === 0;
  } catch {
    return false;
  }
}

export function freezeSvg(svg: string): string {
  return svg
    .replace(SVG_ANIMATION_ELEMENTS, "")
    .replace(/<svg\b[^>]*>/, (tag) => `${tag}${FREEZE_SVG_STYLE}`);
}

async function freezeSvgAnimations(route: Route): Promise<void> {
  const response = await route.fetch();
  const body = await response.text();
  await route.fulfill({
    status: response.status(),
    contentType: "image/svg+xml",
    body: freezeSvg(body),
  });
}

async function waitForRender(page: Page): Promise<void> {
  await page
    .waitForFunction(
      () => {
        const phase = (globalThis as StorybookWindow).__STORYBOOK_PREVIEW__
          ?.currentRender?.phase;
        return (
          phase === undefined ||
          phase === "completed" ||
          phase === "finished" ||
          phase === "errored" ||
          phase === "aborted"
        );
      },
      undefined,
      { timeout: SETTLE_TIMEOUT_MS },
    )
    .catch(() => undefined);
}

/**
 * Waits for the page's network and images to settle. The network-idle wait,
 * the in-page request tracker and the image decode share one `budgetMs`
 * deadline, so a story with a request that never finishes costs one timeout
 * instead of one per wait.
 */
export async function waitForResources(
  page: Pick<Page, "waitForLoadState" | "evaluate">,
  budgetMs = SETTLE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  // Playwright treats a timeout of 0 as "no timeout", so never go below 1 ms.
  const remaining = () => Math.max(1, deadline - Date.now());
  await page
    .waitForLoadState("networkidle", { timeout: remaining() })
    .catch(() => undefined);
  await page.evaluate(
    `globalThis.__stateofpixelRequestsSettled?.(${QUIET_REQUESTS_MS}, ${remaining()})`,
  );
  await page.evaluate(`Promise.race([
    Promise.all(Array.from(document.images, (image) => image.decode().catch(() => undefined))),
    globalThis.__stateofpixelTimeout(${remaining()}),
  ])`);
}

async function stableScreenshot(
  page: Page,
): Promise<{ screenshot: Buffer; stable: boolean }> {
  let previous = await takeScreenshot(page);
  for (const wait of STABLE_SCREENSHOT_WAITS_MS) {
    await page.waitForTimeout(wait);
    const screenshot = await takeScreenshot(page);
    if (screenshot.equals(previous)) {
      return { screenshot, stable: true };
    }
    previous = screenshot;
  }
  return { screenshot: previous, stable: false };
}

function takeScreenshot(page: Page): Promise<Buffer> {
  return page.screenshot({
    fullPage: true,
    animations: "disabled",
    caret: "hide",
  });
}

async function serveStatic(root: string, freezeSvgs: boolean): Promise<Server> {
  const base = path.resolve(root);
  const server = createServer((request, response) => {
    const pathname = decodeURIComponent(
      new URL(request.url ?? "/", "http://localhost").pathname,
    );
    const file = path.join(
      base,
      pathname.endsWith("/") ? `${pathname}index.html` : pathname,
    );
    if (!file.startsWith(`${base}${path.sep}`)) {
      response.writeHead(403).end();
      return;
    }
    stat(file).then(
      (stats) => {
        if (!stats.isFile()) {
          response.writeHead(404).end();
          return;
        }
        const extension = path.extname(file).toLowerCase();
        const headers = {
          "Content-Type":
            CONTENT_TYPES[extension] ?? "application/octet-stream",
          "Cache-Control": "max-age=3600",
        };
        if (freezeSvgs && extension === ".svg") {
          readFile(file, "utf8").then(
            (svg) => response.writeHead(200, headers).end(freezeSvg(svg)),
            () => response.writeHead(404).end(),
          );
          return;
        }
        response.writeHead(200, headers);
        createReadStream(file).pipe(response);
      },
      () => response.writeHead(404).end(),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server;
}

export function parseViewports(value: string): number[] {
  const widths = value.split(",").map((width) => Number(width.trim()));
  if (
    widths.length === 0 ||
    widths.some((width) => !Number.isInteger(width) || width < 1)
  ) {
    throw new InvalidArgumentError("Must look like 375,1280.");
  }
  return widths;
}

export function parseGlobals(value: string): string {
  if (!/^[\w-]+:[^;:]+(;[\w-]+:[^;:]+)*$/.test(value)) {
    throw new InvalidArgumentError("Must look like brand:new;theme:dark.");
  }
  return value;
}

export function parseDelay(value: string): number {
  const delay = Number(value);
  if (!Number.isInteger(delay) || delay < 0) {
    throw new InvalidArgumentError("Must be a whole number of milliseconds.");
  }
  return delay;
}

export function parseDeviceScaleFactor(value: string): number {
  const scale = Number(value);
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new InvalidArgumentError("Must be a number above 0, like 2.");
  }
  return scale;
}
