import { setTimeout as sleep } from "node:timers/promises";

import type { Item } from "../../shared/rule";
import type { Action } from "../runner";
import type { Connection } from "./connection";

/** Reddit's editor format. Links become plain addresses, which Reddit makes clickable. */
const richText = (text: string) =>
  JSON.stringify({
    document: [
      {
        e: "par",
        c: [
          {
            e: "text",
            t: text
              .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "$1 $2")
              .replace(/\s+/g, " ")
              .trim(),
          },
        ],
      },
    ],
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
