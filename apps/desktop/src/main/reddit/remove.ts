import { setTimeout as sleep } from "node:timers/promises";

import type { Item } from "../../shared/rule";
import type { Action } from "../runner";
import type { Connection } from "./connection";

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

export const remove = async (
  { change, editPost }: Connection,
  item: Item,
  action: Action,
  pauseMs: number,
) => {
  const isComment = item.id.startsWith("t1_");
  const target = isComment ? { commentId: item.id } : { postId: item.id };
  const noun = isComment ? "Comment" : "Post";
  switch (item.kind) {
    case "comments":
      if (action.overwrite !== null) {
        await change("UpdateComment", {
          ...target,
          content: { richText: richText(action.overwrite) },
        });
        // Without this wait Reddit asks for a break after two comments.
        if (action.remove) await sleep(pauseMs);
      }
      if (action.remove) await change("DeleteComment", target);
      return;
    case "posts":
      if (action.overwrite !== null) {
        await editPost(item.id, richText(action.overwrite));
        if (action.remove) await sleep(pauseMs);
      }
      if (action.remove) await change("DeletePost", target);
      return;
    case "votes":
      return change(`Update${noun}VoteState`, { ...target, voteState: "NONE" });
    case "saved":
      return change(`Update${noun}SaveState`, { ...target, saveState: "NONE" });
    case "hidden":
      return change("UpdatePostHideState", { ...target, hideState: "NONE" });
  }
};
