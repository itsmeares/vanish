import { describe, expect, it } from "vite-plus/test";

import type { Item } from "../../shared/rule";
import { Skipped, type Action } from "../runner";
import { createConnection, type Response } from "./connection";
import { remove } from "./remove";

const CHAT = '<rs-current-user id="t2_me" display-name="sunny_meadow">';
const DELETE: Action = { overwrite: null, remove: true };

const ok = (operation: string): Response => ({
  status: 200,
  text: JSON.stringify({
    data: {
      [operation[0].toLowerCase() + operation.slice(1)]: {
        ok: true,
        errors: null,
      },
    },
    errors: [],
  }),
});

const run = async (
  kind: Item["kind"],
  id: string,
  action = DELETE,
  answer: (operation: string) => Response = ok,
  page = "",
) => {
  const sent: { operation: string; input: Record<string, unknown> }[] = [];
  const connection = await createConnection({
    release: "1",
    csrfToken: async () => "token",
    signIn: async () => "session",
    send: async ({ path, method, body }) => {
      if (method === "GET")
        return { status: 200, text: path.startsWith("/r/") ? page : CHAT };
      if (path.startsWith("/svc/shreddit/edit-post/")) {
        const form = Object.fromEntries(new URLSearchParams(body));
        sent.push({ operation: path, input: form });
        return answer("edit-post");
      }
      const { operation, variables, csrf_token } = JSON.parse(body ?? "");
      expect(csrf_token).toBe("token");
      sent.push({ operation, input: variables.input });
      return answer(operation);
    },
  });
  const item: Item = {
    id,
    kind,
    community: "test",
    title: "",
    body: "",
    url: "https://www.reddit.com/r/test/comments/a/",
    score: null,
    createdAt: null,
    isText: null,
  };
  await remove(connection, item, action, 0);
  return sent;
};

describe("Reddit removal", () => {
  it("sends the request each kind of item needs", async () => {
    expect(await run("posts", "t3_a")).toEqual([
      { operation: "DeletePost", input: { postId: "t3_a" } },
    ]);
    expect(await run("votes", "t1_a")).toEqual([
      {
        operation: "UpdateCommentVoteState",
        input: { commentId: "t1_a", voteState: "NONE" },
      },
    ]);
    expect(await run("saved", "t3_a")).toEqual([
      {
        operation: "UpdatePostSaveState",
        input: { postId: "t3_a", saveState: "NONE" },
      },
    ]);
    expect(await run("hidden", "t3_a")).toEqual([
      {
        operation: "UpdatePostHideState",
        input: { postId: "t3_a", hideState: "NONE" },
      },
    ]);
  });

  it("overwrites a comment before it deletes it", async () => {
    const [edit, gone] = await run("comments", "t1_a", {
      overwrite:
        "amber oak\n\nRemoved with [Vanish](https://example.com).\nBye",
      remove: true,
    });
    expect(edit.operation).toBe("UpdateComment");
    expect(
      JSON.parse((edit.input.content as { richText: string }).richText),
    ).toEqual({
      document: [
        {
          e: "par",
          c: [{ e: "text", t: "amber oak" }],
        },
        {
          e: "par",
          c: [
            { e: "text", t: "Removed with " },
            { e: "link", t: "Vanish", u: "https://example.com" },
            { e: "text", t: "." },
            { e: "br" },
            { e: "text", t: "Bye" },
          ],
        },
      ],
    });
    expect(gone).toEqual({
      operation: "DeleteComment",
      input: { commentId: "t1_a" },
    });
  });

  it("overwrites a text post before it deletes it, and stops if that fails", async () => {
    const action = { overwrite: "amber oak", remove: true };
    const edited = {
      status: 200,
      text: '<div data-edit-post-result="success">',
    };
    const sent = await run("posts", "t3_a", action, (operation) =>
      operation === "edit-post" ? edited : ok(operation),
    );
    expect(sent).toEqual([
      {
        operation: "/svc/shreddit/edit-post/t3_a",
        input: {
          content:
            '{"document":[{"e":"par","c":[{"e":"text","t":"amber oak"}]}]}',
          mode: "richText",
          csrf_token: "token",
        },
      },
      { operation: "DeletePost", input: { postId: "t3_a" } },
    ]);
    await expect(
      run("posts", "t3_a", action, () => ({ status: 200, text: "<div>" })),
    ).rejects.toThrow("did not confirm the new text");
  });

  it("does not delete a comment whose overwrite was refused", async () => {
    const asked: string[] = [];
    await expect(
      run("comments", "t1_a", { overwrite: "x", remove: true }, (operation) => {
        asked.push(operation);
        return {
          status: 200,
          text: '{"data":{"updateComment":{"ok":false,"errors":[{"message":"Too old"}]}},"errors":[]}',
        };
      }),
    ).rejects.toThrow("Too old");
    expect(asked).toEqual(["UpdateComment"]);
  });

  it("goes on only if the page shows a refused item is gone", async () => {
    const refuse =
      (...refused: string[]) =>
      (operation: string): Response =>
        refused.includes(operation)
          ? {
              status: 200,
              text: JSON.stringify({
                data: {
                  [operation[0].toLowerCase() + operation.slice(1)]: {
                    ok: false,
                    errors: null,
                  },
                },
                errors: [],
              }),
            }
          : ok(operation);
    const both = { overwrite: "x", remove: true };
    const tree =
      '<shreddit-comment-tree thingId="t1_a"></shreddit-comment-tree>';
    const asked = async (...args: Parameters<typeof run>) =>
      (await run(...args)).map(({ operation }) => operation);

    // Removed by a moderator: no new text, but deleting works.
    expect(
      await asked("comments", "t1_a", both, refuse("UpdateComment"), tree),
    ).toEqual(["UpdateComment", "DeleteComment"]);
    for (const [kind, id, page] of [
      [
        "comments",
        "t1_a",
        `${tree}<shreddit-comment thingId="t1_a" is-comment-deleted>`,
      ],
      ["posts", "t3_a", '<shreddit-post id="t3_a" is-author-deleted>'],
    ] as const)
      await run(kind, id, DELETE, refuse("DeleteComment", "DeletePost"), page);

    for (const [kind, id, page] of [
      ["comments", "t1_a", `${tree}<shreddit-comment thingId="t1_a">`],
      ["comments", "t1_a", "<main>"],
      [
        "comments",
        "t1_a",
        `${tree}<shreddit-comment thingId="t1_a" is-author-deleted>`,
      ],
      ["posts", "t3_a", '<shreddit-post id="t3_a">'],
    ] as const)
      await expect(
        run(kind, id, DELETE, refuse("DeleteComment", "DeletePost"), page),
      ).rejects.toThrow("did not confirm");

    await expect(
      run(
        "comments",
        "t1_a",
        { overwrite: "x", remove: false },
        refuse("UpdateComment"),
        tree,
      ),
    ).rejects.toThrow("no longer shows");

    // Not shown is no proof of a delete, so it is not counted as one.
    await expect(
      run("comments", "t1_a", DELETE, refuse("DeleteComment"), tree),
    ).rejects.toBeInstanceOf(Skipped);
  });

  it("leaves an item behind an age check and says why", async () => {
    const denied = (operation: string): Response => ({
      status: 200,
      text: JSON.stringify({
        data: {
          [operation[0].toLowerCase() + operation.slice(1)]: {
            ok: false,
            errors: [{ message: "Permission denied" }],
          },
        },
        errors: [],
      }),
    });
    const gate =
      '<faceplate-partial src="/svc/shreddit/partial/x/mature-access?data=1">';
    await expect(
      run("votes", "t3_a", DELETE, denied, gate),
    ).rejects.toBeInstanceOf(Skipped);
    const both = { overwrite: "x", remove: true };
    await expect(run("comments", "t1_a", both, denied, gate)).rejects.toThrow(
      "Delete only still works",
    );
    await expect(
      run(
        "votes",
        "t3_a",
        DELETE,
        denied,
        '<shreddit-post id="t3_a" is-author-deleted>',
      ),
    ).rejects.toThrow("Permission denied");
  });

  it("reads how long a break Reddit asks for", async () => {
    const ask = (unit: string) =>
      run("comments", "t1_a", { overwrite: "x", remove: true }, () => ({
        status: 200,
        text: JSON.stringify({
          data: {
            updateComment: {
              ok: false,
              errors: [
                {
                  message: `Looks like you've been doing that a lot. Take a break for 3 ${unit} before trying again.`,
                },
              ],
            },
          },
          errors: [],
        }),
      }));
    await expect(ask("saniye")).rejects.toMatchObject({ waitMs: 3000 });
    await expect(ask("minutes")).rejects.toMatchObject({ waitMs: 180_000 });
    await expect(ask("parsecs")).rejects.toThrow("did not accept");
  });

  it("stops on a rate limit, an unreadable answer and an unclear one", async () => {
    const answers: [Response, string][] = [
      [{ status: 429, text: "" }, "slow down"],
      [{ status: 200, text: "<html>" }, "not readable"],
      [{ status: 200, text: '{"data":null,"errors":[]}' }, "did not confirm"],
    ];
    for (const [answer, message] of answers)
      await expect(run("posts", "t3_a", DELETE, () => answer)).rejects.toThrow(
        message,
      );
  });
});
