// Which team runs a seller: the GitHub owner of its repo, else the host it is served from.
import type { Seller } from "@ix/shared";

const SHARED_HOSTS =
  /\.(vercel\.app|fly\.dev|pages\.dev|sslip\.io|nip\.io|railway\.app|onrender\.com|phala\.network|instabox\.tech|cloudapp\.azure\.com|trycloudflare\.com)$/;

export function teamOf(s: Pick<Seller, "endpoint"> & { repo?: string | undefined }): string {
  const gh = s.repo ? /github\.com\/([^/]+)/i.exec(s.repo) : null;
  if (gh?.[1]) return `gh:${gh[1].toLowerCase()}`;
  let host: string;
  try {
    host = new URL(s.endpoint).hostname.toLowerCase();
  } catch {
    return s.endpoint;
  }
  if (SHARED_HOSTS.test(host) || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return host;
  return host.split(".").slice(-2).join(".");
}
