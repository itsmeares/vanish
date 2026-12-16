import { setTimeout as sleep } from "node:timers/promises";

import { parse } from "node-html-parser";

import type { Item } from "../../shared/rule";
import { Gone, type Action } from "../runner";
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
 * Looks at the item's own page. True only if it shows the item as deleted, or
 * is about this comment and has no such comment, as after a moderator removed
 * it. Any other page, like an age check, proves nothing.
 */
const isGone = async ({ read }: Connection, { id, url }: Item) => {
  if (!url) return false;
  const page = parse(await read(new URL(url).pathname, "page"));
  if (id.startsWith("t3_"))
    return (
      page
        .querySelector(`shreddit-post[id="${id}"]`)
        ?.hasAttribute("is-author-deleted") ?? false
    );
  const comment = page.querySelector(`shreddit-comment[thingId="${id}"]`);
  return comment
    ? comment.hasAttribute("is-comment-deleted")
    : page.querySelector(`shreddit-comment-tree[thingId="${id}"]`) !== null;
};

export const remove = async (
  connection: Connection,
  item: Item,
  action: Action,
  pauseMs: number,
) => {
  const { change, editPost } = connection;
  /** False if Reddit refused because the item is gone. */
  const worked = async (work: Promise<void>) => {
    try {
      await work;
      return true;
    } catch (error) {
      if (error instanceof Refused && (await isGone(connection, item)))
        return false;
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
            throw new Gone(
              "Already gone from Reddit, so nothing to overwrite.",
            );
          return;
        }
        // Without this wait Reddit asks for a break after two comments.
        await sleep(pauseMs);
      }
      // A comment a moderator removed cannot be overwritten, but it can still
      // be deleted, so gone items are asked for too.
      if (action.remove) await worked(change(`Delete${noun}`, target));
      return;
    case "votes":
      return change(`Update${noun}VoteState`, { ...target, voteState: "NONE" });
    case "saved":
      return change(`Update${noun}SaveState`, { ...target, saveState: "NONE" });
    case "hidden":
      return change("UpdatePostHideState", { ...target, hideState: "NONE" });
  }
};
