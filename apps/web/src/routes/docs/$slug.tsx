import { createFileRoute, notFound } from "@tanstack/react-router";
import { DocsArticle } from "../../components/docs/mdx";
import { docsHead, loadDocMeta, QUICKSTART } from "../../content/docs/route";

export const Route = createFileRoute("/docs/$slug")({
  loader: async ({ params }) => {
    const meta =
      params.slug === QUICKSTART ? undefined : await loadDocMeta(params.slug);
    if (meta === undefined) {
      throw notFound();
    }
    return meta;
  },
  head: ({ params, loaderData }) => docsHead(params.slug, loaderData),
  component: DocRoute,
});

function DocRoute() {
  const { slug } = Route.useParams();
  return <DocsArticle slug={slug} />;
}
