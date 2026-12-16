import type { Session, WebContents } from "electron";

import { SlowDown } from "../runner";

export const ORIGIN = "https://www.reddit.com";
const TIMEOUT_MS = 60_000;

export type Request = {
  path: string;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
};
export type Response = { status: number; text: string };

/** One signed-in Reddit page that requests are sent from. */
export type Connection = {
  user: string;
  /** False once someone signed in again, maybe as another person. */
  sameSignIn: () => Promise<boolean>;
  /** Reads a page or a part of one. */
  read: (path: string, part: "page" | "partial") => Promise<string>;
  /** Makes one change and returns only once Reddit confirmed it. */
  change: (operation: string, input: Record<string, unknown>) => Promise<void>;
  /** Replaces the text of a text post. */
  editPost: (id: string, richText: string) => Promise<void>;
};

/** Reddit said no to one change. The item may be gone or behind an age check. */
export class Refused extends Error {}

const explain = (status: number) => {
  if (status === 429)
    return "Reddit asked to slow down. Wait a few minutes before you go on.";
  if (status === 401 || status === 403)
    return `Reddit refused the request (${status}). Open Reddit and check that you are still signed in.`;
  return `Reddit answered with an error (${status}).`;
};

// "Looks like you've been doing that a lot. Take a break for 3 seconds before
// trying again." Reddit writes the unit in the account's language. An unknown
// unit is no known length, so it stops the run like any other error.
const UNITS: Record<string, number> = {
  second: 1000,
  seconds: 1000,
  saniye: 1000,
  minute: 60_000,
  minutes: 60_000,
  dakika: 60_000,
};
const breakMs = (reason: string) => {
  const [, amount, unit] =
    /doing that a lot.*?(\d+)\s*(\p{L}+)/iu.exec(reason) ?? [];
  const length = unit && UNITS[unit.toLowerCase()];
  return length ? Number(amount) * length : null;
};

/** Reddit can answer 200 and still refuse, so only a clear yes counts. */
const confirmed = (operation: string, text: string) => {
  let answer: {
    data?: Record<string, { ok?: boolean; errors?: unknown } | null> | null;
    errors?: unknown[];
  };
  try {
    answer = JSON.parse(text);
  } catch {
    throw new Error(`Reddit's answer to ${operation} was not readable.`);
  }
  const result = answer.data?.[operation[0].toLowerCase() + operation.slice(1)];
  if (result?.ok === true && !result.errors && !answer.errors?.length) return;
  const reason = [result?.errors, answer.errors]
    .flat()
    .map((error) => (error as { message?: unknown } | null)?.message)
    .find((message) => typeof message === "string");
  const wait = reason ? breakMs(reason) : null;
  if (wait !== null)
    throw new SlowDown(
      "Reddit asked for a short break. Vanish goes on after it.",
      wait,
    );
  if (reason)
    throw new Refused(`Reddit did not accept ${operation}: ${reason}`);
  const message = `Reddit did not confirm ${operation}. Its answer: ${text.slice(0, 300)}`;
  throw result?.ok === false ? new Refused(message) : new Error(message);
};

export const createConnection = async ({
  send,
  csrfToken,
  signIn,
  release,
}: {
  send: (request: Request) => Promise<Response>;
  csrfToken: () => Promise<string | undefined>;
  /** A value that changes with every sign-in. */
  signIn: () => Promise<string | undefined>;
  release: string;
}): Promise<Connection> => {
  const read: Connection["read"] = async (path, part) => {
    const { status, text } = await send({
      path,
      method: "GET",
      headers:
        part === "page"
          ? { accept: "text/vnd.reddit.hybrid+html, text/html;q=0.9" }
          : {
              accept: "text/vnd.reddit.partial+html, text/html;q=0.9",
              "content-type": "application/x-www-form-urlencoded",
              "x-reddit-client-version": release,
            },
    });
    if (status !== 200) throw new Error(explain(status));
    return text;
  };

  const signedIn = await signIn();
  const chat = await read("/svc/shreddit/reddit-chat", "partial");
  const user = /<rs-current-user\b[^>]*\sdisplay-name="([\w-]+)"/.exec(
    chat,
  )?.[1];
  if (!user) throw new Error("Reddit did not say which account is signed in.");

  const token = async () => {
    const value = await csrfToken();
    if (!value)
      throw new Error("Reddit's sign-in is incomplete. Open Reddit again.");
    return value;
  };

  return {
    user,
    sameSignIn: async () => (await signIn()) === signedIn,
    read,
    editPost: async (id, richText) => {
      const { status, text } = await send({
        path: `/svc/shreddit/edit-post/${id}`,
        method: "POST",
        headers: {
          accept: "text/vnd.reddit.partial+html, application/json",
          "content-type": "application/x-www-form-urlencoded",
          "x-reddit-client-version": release,
        },
        body: new URLSearchParams({
          content: richText,
          mode: "richText",
          csrf_token: await token(),
        }).toString(),
      });
      if (status !== 200) throw new Error(explain(status));
      if (!text.includes('data-edit-post-result="success"'))
        throw new Refused("Reddit did not confirm the new text of a post.");
    },
    change: async (operation, input) => {
      const csrf_token = await token();
      const { status, text } = await send({
        path: "/svc/shreddit/graphql",
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({ operation, variables: { input }, csrf_token }),
      });
      if (status !== 200) throw new Error(explain(status));
      confirmed(operation, text);
    },
  };
};

// Away from the page's own scripts, which could replace `fetch`.
const WORLD = 1001;

/** Connects through a loaded Reddit page, so requests leave as the site's own do. */
export const connectPage = async (contents: WebContents, session: Session) => {
  const run = async <T>(code: string): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    let onDestroyed = () => {};
    try {
      return await Promise.race([
        contents.executeJavaScriptInIsolatedWorld(WORLD, [
          { code },
        ]) as Promise<T>,
        // A page that closes or moves on never answers.
        new Promise<never>((_resolve, reject) => {
          onDestroyed = () => reject(new Error("Reddit's page was closed."));
          contents.once("destroyed", onDestroyed);
          timer = setTimeout(
            () => reject(new Error("Reddit did not answer in time.")),
            TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
      contents.off("destroyed", onDestroyed);
    }
  };

  const page = await run<{ signedIn: boolean; release: string | null } | null>(
    `(() => {
      const app = document.querySelector("shreddit-app");
      return app && {
        signedIn: app.getAttribute("user-logged-in") === "true",
        release: app.getAttribute("release"),
      };
    })()`,
  );
  if (!page?.release)
    throw new Error(
      "Reddit showed a page Vanish does not know. Open Reddit and see if it asks for something.",
    );
  if (!page.signedIn)
    throw new Error("You are signed out of Reddit. Open Reddit and sign in.");

  const cookie = async (name: string) =>
    (await session.cookies.get({ url: ORIGIN, name }))[0]?.value;
  return createConnection({
    release: page.release,
    csrfToken: () => cookie("csrf_token"),
    signIn: () => cookie("reddit_session"),
    send: ({ path, ...init }) =>
      run<Response>(
        `fetch(${JSON.stringify(ORIGIN + path)}, ${JSON.stringify(init)})
          .then(async (response) => ({ status: response.status, text: await response.text() }))`,
      ),
  });
};
