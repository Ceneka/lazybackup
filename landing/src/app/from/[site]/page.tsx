import Home from "../../page";

// The home page under one path per place we post a link. Cloudflare Web
// Analytics drops query strings, so utm_* parameters would not show up there.
// The metadata re-exported from the home page keeps the canonical URL at "/".
export { metadata } from "../../page";

const SITES = ["reddit", "lemmy", "fossfeed", "selfhst", "unraid", "xda"];

export const dynamicParams = false;

export function generateStaticParams() {
  return SITES.map((site) => ({ site }));
}

export default Home;
