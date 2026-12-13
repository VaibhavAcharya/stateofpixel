import { pageLinks, pageMeta, SITE_URL } from "../../lib/pageMeta";
import type { DocMeta } from "./index";

export const QUICKSTART = "quickstart";

const metas = import.meta.glob<DocMeta>("./*.mdx", { import: "meta" });

export function docsPath(slug: string): string {
  return slug === QUICKSTART ? "/docs" : `/docs/${slug}`;
}

export async function loadDocMeta(slug: string): Promise<DocMeta | undefined> {
  return metas[`./${slug}.mdx`]?.();
}

export function docsHead(slug: string, meta: DocMeta | undefined) {
  if (meta === undefined) {
    return {};
  }
  const page = {
    path: docsPath(slug),
    title: meta.title,
    description: meta.description,
  };
  return {
    meta: [{ title: `${meta.title} / Docs / stateofpixel` }, ...pageMeta(page)],
    links: [
      ...pageLinks(page),
      {
        rel: "alternate",
        type: "text/markdown",
        href: `${SITE_URL}${page.path}.md`,
      },
    ],
  };
}
