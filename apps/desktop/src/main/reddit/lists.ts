import { setTimeout as sleep } from "node:timers/promises";

import { parse, type HTMLElement } from "node-html-parser";

import type { Kind } from "../../shared/platforms";
import type { Item } from "../../shared/rule";
import { ORIGIN, type Connection } from "./connection";

const LISTS: Record<Kind, string[]> = {
  comments: ["comments"],
  posts: ["submitted"],
  votes: ["upvoted", "downvoted"],
  saved: ["saved"],
  hidden: ["hidden"],
};

const number = (value: string | undefined) =>
  value && Number.isFinite(Number(value)) ? Number(value) : null;

const time = (value: string | undefined) => {
  const parsed = Date.parse(value ?? "");
  return Number.isNaN(parsed) ? null : parsed;
};

/** The paragraphs of a comment or text post. */
const bodyText = (element: HTMLElement) =>
  element.querySelector('[id$="-post-rtjson-content"]')?.structuredText ?? "";

/** "r/test" is the subreddit test; "u/name" is a profile, which Reddit calls u_name. */
const community = (prefixed: string) =>
  prefixed.replace(/^r\//, "").replace(/^u\//, "u_");

const toPost = (post: HTMLElement, kind: Kind): Item => ({
  id: post.getAttribute("id") ?? "",
  kind,
  community: community(post.getAttribute("subreddit-prefixed-name") ?? ""),
  title: post.getAttribute("post-title") ?? "",
  body: bodyText(post),
  url: ORIGIN + (post.getAttribute("permalink") ?? "/"),
  score: number(post.getAttribute("score")),
  createdAt: time(post.getAttribute("created-timestamp")),
  isText: post.getAttribute("post-type") === "text",
});

const toComment = (comment: HTMLElement, kind: Kind): Item => {
  const href = comment.getAttribute("href") ?? "/";
  const [type, name] = href.split("/").filter(Boolean);
  return {
    id: comment.getAttribute("comment-id") ?? "",
    kind,
    community: type === "r" ? name : `u_${name ?? ""}`,
    title: comment.querySelector("h2")?.text.trim() ?? "",
    body: bodyText(comment),
    url: ORIGIN + href,
    score: number(
      comment
        .querySelector("shreddit-comment-action-row")
        ?.getAttribute("score"),
    ),
    createdAt: time(
      comment.querySelector("faceplate-timeago")?.getAttribute("ts"),
    ),
    isText: null,
  };
};

/** Reads one page of a profile list: its items, and where the next page is. */
export const readPage = (html: string, kind: Kind, user: string) => {
  const root = parse(html);
  const elements = root.querySelectorAll(
    "shreddit-post, shreddit-profile-comment",
  );
  const items = elements.flatMap((element) => {
    const isComment = element.rawTagName === "shreddit-profile-comment";
    const author = isComment
      ? element
          .querySelector("shreddit-overflow-menu")
          ?.getAttribute("author-name")
      : element.getAttribute("author");
    // Never put someone else's comment or post on a delete list.
    if ((kind === "comments" || kind === "posts") && author !== user) return [];
    const item = isComment ? toComment(element, kind) : toPost(element, kind);
    if (!/^t[13]_\w+$/.test(item.id))
      throw new Error("Reddit's list has an item Vanish cannot read.");
    return [item];
  });
  const next = root
    .querySelector('faceplate-partial[slot="load-after"]')
    ?.getAttribute("src");
  // Every page links to the next one, says the list is over, or says it is
  // empty. Otherwise it was cut short, or Reddit changed and items would be missed.
  const ended =
    root.querySelector("#end-of-feed-tracker") ||
    (elements.length === 0 && root.querySelector("#empty-feed-content"));
  if (!next && !ended)
    throw new Error("Reddit's list stopped early, so some items are missing.");
  if (next && !next.startsWith("/svc/shreddit/profiles/"))
    throw new Error("Reddit's list continues somewhere Vanish does not know.");
  return { items, next: next ?? null };
};

/** Says whether a profile page belongs to the signed-in account. */
const isOwner = (html: string, user: string) =>
  parse(html)
    .querySelectorAll("#main-content [data-faceplate-tracking-context]")
    .some((element) => {
      try {
        const { profile } = JSON.parse(
          element.getAttribute("data-faceplate-tracking-context") ?? "",
        );
        return profile?.context === "owner" && profile.name === user;
      } catch {
        return false;
      }
    });

/** Reads every page of one kind, with a pause between pages. */
export const scan = async (
  { user, read }: Connection,
  kind: Kind,
  pauseMs: number,
  onItems: (items: Item[]) => void,
) => {
  let started = false;
  for (const list of LISTS[kind]) {
    const seen = new Set<string>();
    let next: string | null =
      `/user/${user}/${list}/?screen_view_count=1&ext-referrer=DIRECT`;
    while (next) {
      if (seen.has(next))
        throw new Error("Reddit's list keeps repeating the same page.");
      const first = seen.size === 0;
      seen.add(next);
      if (started) await sleep(pauseMs);
      started = true;
      const html: string = await read(next, first ? "page" : "partial");
      if (first && !isOwner(html, user))
        throw new Error(`Reddit did not show u/${user}'s own ${list} list.`);
      const page = readPage(html, kind, user);
      onItems(page.items);
      next = page.next;
    }
  }
};
