import { createFileRoute, redirect } from "@tanstack/react-router";
import { CHANGELOG_URL } from "../lib/links";

export const Route = createFileRoute("/changelog")({
  beforeLoad: () => {
    throw redirect({ href: CHANGELOG_URL });
  },
});
