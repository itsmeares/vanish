import { describe, expect, it } from "vite-plus/test";

import type { Item } from "../../shared/rule";
import type { Connection } from "./connection";
import { readPage, scan } from "./lists";

const END = '<span id="end-of-feed-tracker"></span>';
const more = (src: string) =>
  `<faceplate-partial slot="load-after" src="${src}"></faceplate-partial>`;

const post = (id: string, author = "sunny_meadow") => `
  <shreddit-post permalink="/r/test/comments/${id}/a_title/" user-id="t2_me"
    created-timestamp="2026-12-16T20:41:31.637000+0000" id="t3_${id}"
    post-type="text" post-title="Salt &amp; pepper" score="12" author="${author}"
    subreddit-prefixed-name="r/test">
    <shreddit-post-text-body><div id="t3_${id}-post-rtjson-content"><p>hi there</p></div></shreddit-post-text-body>
    <shreddit-post-overflow-menu id="menu"></shreddit-post-overflow-menu>
  </shreddit-post>`;

const comment = (id: string, author = "sunny_meadow") => `
  <shreddit-profile-comment href="/r/test/comments/1abc/comment/${id}/?context=3" comment-id="t1_${id}">
    <h2><a href="/r/test/comments/1abc/a_title/">A thread</a></h2>
    <faceplate-timeago ts="2026-12-16T20:41:50.030000+0000"></faceplate-timeago>
    <div id="-post-rtjson-content"><p>first line</p><p>second line</p></div>
    <shreddit-comment-action-row score="-3">
      <shreddit-overflow-menu author-name="${author}"></shreddit-overflow-menu>
    </shreddit-comment-action-row>
  </shreddit-profile-comment>`;

const profile = (body: string, context = "owner") =>
  `<main id="main-content"><div data-faceplate-tracking-context="{&quot;profile&quot;:{&quot;name&quot;:&quot;sunny_meadow&quot;,&quot;context&quot;:&quot;${context}&quot;}}">${body}</div></main>`;

const connection = (pages: Record<string, string>): Connection => ({
  user: "sunny_meadow",
  sameSignIn: async () => true,
  read: async (path) => {
    const page = pages[path.split("?screen")[0]];
    if (page === undefined) throw new Error(`Unexpected ${path}`);
    return page;
  },
  editPost: async () => {
    throw new Error("A scan changes nothing.");
  },
  change: async () => {
    throw new Error("A scan changes nothing.");
  },
});

const collect = async (
  pages: Record<string, string>,
  kind: Item["kind"],
): Promise<string[]> => {
  const found: string[] = [];
  await scan(connection(pages), kind, 0, (items) =>
    found.push(...items.map((item) => item.id)),
  );
  return found;
};

describe("Reddit lists", () => {
  it("reads a post and a comment", () => {
    const { items, next } = readPage(
      post("1abc") + comment("2def") + END,
      "saved",
      "sunny_meadow",
    );
    expect(next).toBeNull();
    expect(items).toEqual([
      {
        id: "t3_1abc",
        kind: "saved",
        community: "test",
        title: "Salt & pepper",
        body: "hi there",
        url: "https://www.reddit.com/r/test/comments/1abc/a_title/",
        score: 12,
        createdAt: Date.UTC(2026, 11, 16, 20, 41, 31, 637),
        isText: true,
      },
      {
        id: "t1_2def",
        kind: "saved",
        community: "test",
        title: "A thread",
        body: "first line\nsecond line",
        url: "https://www.reddit.com/r/test/comments/1abc/comment/2def/?context=3",
        score: -3,
        createdAt: Date.UTC(2026, 11, 16, 20, 41, 50, 30),
        isText: null,
      },
    ]);
  });

  it("never lists someone else's comments or posts for deletion", () => {
    const html = post("1", "stranger") + comment("2", "stranger") + END;
    expect(readPage(html, "posts", "sunny_meadow").items).toEqual([]);
    expect(readPage(html, "comments", "sunny_meadow").items).toEqual([]);
  });

  it("follows every page of both vote lists", async () => {
    const next = "/svc/shreddit/profiles/profile_upvoted-more-posts/new/";
    expect(
      await collect(
        {
          "/user/sunny_meadow/upvoted/": profile(post("1") + more(next)),
          [next]: post("2") + END,
          "/user/sunny_meadow/downvoted/": profile(post("3") + END),
        },
        "votes",
      ),
    ).toEqual(["t3_1", "t3_2", "t3_3"]);
  });

  it("accepts a list Reddit says is empty", async () => {
    expect(
      await collect(
        {
          "/user/sunny_meadow/submitted/": profile(
            '<div id="empty-feed-content"></div>',
          ),
        },
        "posts",
      ),
    ).toEqual([]);
  });

  it("stops when a list is cut short, repeats, or is not the person's own", async () => {
    const list = "/user/sunny_meadow/hidden/";
    const next = "/svc/shreddit/profiles/profile_hidden-more-posts/new/";
    await expect(
      collect({ [list]: profile(post("1")) }, "hidden"),
    ).rejects.toThrow("stopped early");
    await expect(
      collect(
        { [list]: profile(more(next)), [next]: post("1") + more(next) },
        "hidden",
      ),
    ).rejects.toThrow("repeating");
    await expect(
      collect({ [list]: profile(post("1") + END, "visitor") }, "hidden"),
    ).rejects.toThrow("own hidden list");
  });
});
