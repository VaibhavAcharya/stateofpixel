import { createFileRoute } from "@tanstack/react-router";
import { DocsArticle } from "../../components/docs/mdx";
import { docsHead, loadDocMeta, QUICKSTART } from "../../content/docs/route";

export const Route = createFileRoute("/docs/")({
  loader: () => loadDocMeta(QUICKSTART),
  head: ({ loaderData }) => docsHead(QUICKSTART, loaderData),
  component: () => <DocsArticle slug={QUICKSTART} />,
});
