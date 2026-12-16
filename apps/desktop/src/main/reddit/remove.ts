import { setTimeout as sleep } from "node:timers/promises";

import { parse } from "node-html-parser";

import type { Item } from "../../shared/rule";
import { Skipped, type Action } from "../runner";
import { Refused, type Connection } from "./connection";

type Node =
  | { e: "text"; t: string }
  | { e: "link"; t: string; u: string }
  | { e: "br" };

const LINK = /\[([^\]]+)\]\((https?:[^)\s]+)\)/g;

const line = (text: string): Node[] => {
  const nodes: Node[] = [];
  let end = 0;
  for (const match of text.matchAll(LINK)) {
    if (match.index > end)
      nodes.push({ e: "text", t: text.slice(end, match.index) });
    nodes.push({ e: "link", t: match[1], u: match[2] });
    end = match.index + match[0].length;
  }
  if (end < text.length) nodes.push({ e: "text", t: text.slice(end) });
  return nodes;
};

/** Reddit's editor format: a blank line starts a paragraph, and `[word](address)` is a link. */
const richText = (text: string) =>
  JSON.stringify({
    document: text
      .trim()
      .split(/\n\s*\n/)
      .map((paragraph) => ({
        e: "par",
        c: paragraph
          .split("\n")
          .flatMap((part, index): Node[] =>
            index === 0 ? line(part) : [{ e: "br" }, ...line(part)],
          ),
      })),
  });

/**
 * Looks at the page of an item Reddit refused to change. "Not shown" is a page
 * about this comment without the comment, as after a moderator removed it. That
 * does not prove it is deleted.
 */
const look = async ({ read }: Connection, { id, url }: Item) => {
  if (!url) return "unknown";
  const page = parse(await read(new URL(url).pathname, "page"));
  const isPost = id.startsWith("t3_");
  const item = page.querySelector(
    isPost ? `shreddit-post[id="${id}"]` : `shreddit-comment[thingId="${id}"]`,
  );
  if (item)
    return item.hasAttribute(
      isPost ? "is-author-deleted" : "is-comment-deleted",
    )
      ? "gone"
      : "unknown";
  if (page.querySelector(`shreddit-comment-tree[thingId="${id}"]`))
    return "not shown";
  return page.querySelector('faceplate-partial[src*="/mature-access?"]')
    ? "age check"
    : "unknown";
};

export const remove = async (
  connection: Connection,
  item: Item,
  action: Action,
  pauseMs: number,
) => {
  const { change, editPost } = connection;
  // Only for the person's own words. A vote can outlive the post's author.
  const own = item.kind === "comments" || item.kind === "posts";
  /** False if Reddit refused because there is nothing left to change. */
  const worked = async (work: Promise<void>, deletes = false) => {
    try {
      await work;
      return true;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      const found = await look(connection, item);
      if (found === "gone" && own) return false;
      if (found === "not shown" && own) {
        if (!deletes) return false;
        throw new Skipped(
          "Reddit no longer shows this comment and did not confirm the delete.",
        );
      }
      if (found === "age check")
        throw new Skipped(
          action.overwrite !== null && action.remove
            ? "Reddit wants to check your age before it lets you overwrite this. Delete only still works."
            : "Reddit wants to check your age before it lets you change this.",
        );
      throw error;
    }
  };
  const isComment = item.id.startsWith("t1_");
  const target = isComment ? { commentId: item.id } : { postId: item.id };
  const noun = isComment ? "Comment" : "Post";
  switch (item.kind) {
    case "comments":
    case "posts":
      if (action.overwrite !== null) {
        const text = richText(action.overwrite);
        const written = await worked(
          isComment
            ? change("UpdateComment", {
                ...target,
                content: { richText: text },
              })
            : editPost(item.id, text),
        );
        if (!action.remove) {
          if (!written)
            throw new Skipped(
              "Reddit no longer shows this, so there is nothing to overwrite.",
            );
          return;
        }
        // Without this wait Reddit asks for a break after two comments.
        await sleep(pauseMs);
      }
      // A comment a moderator removed cannot be overwritten, but it can still
      // be deleted, so gone items are asked for too.
      if (action.remove) await worked(change(`Delete${noun}`, target), true);
      return;
    case "votes":
      await worked(
        change(`Update${noun}VoteState`, { ...target, voteState: "NONE" }),
      );
      return;
    case "saved":
      await worked(
        change(`Update${noun}SaveState`, { ...target, saveState: "NONE" }),
      );
      return;
    case "hidden":
      await worked(
        change("UpdatePostHideState", { ...target, hideState: "NONE" }),
      );
      return;
  }
};
