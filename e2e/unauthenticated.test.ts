import { describe, expect, inject, it } from "vitest";
import { commands } from "vitest/browser";
import { ApiError, createClient } from "../src/index.ts";
import { hidesUnauthenticatedAnswers, pods } from "./fixtures.ts";

// Why WebKit fails a request the API server does not authenticate with a
// network error instead of showing the 401 or 403 (#89): the API server closes
// an HTTP/2 connection with GOAWAY after such an answer, and WebKit then drops
// the answer. Over HTTP/1.1 it shows it. These tests keep the comparison, so
// that a change in WebKit or in Kubernetes makes one of them fail.

const anonymous = { token: undefined, status: 403, reason: "Forbidden" };
const rejected = { token: "not-a-valid-token", status: 401, reason: "Unauthorized" };

describe("an answer to a request the API server does not authenticate", () => {
  it("is followed by GOAWAY over HTTP/2, unlike an answer to one it does", async () => {
    const apiServer = inject("apiServer");
    // kind lets anonymous requests in, as a user without any permission.
    for (const { token, status } of [anonymous, rejected]) {
      expect(await commands.listOverHttp2(apiServer, token)).toEqual({
        protocol: "h2",
        status,
        goaway: true,
      });
    }
    expect(await commands.listOverHttp2(apiServer, inject("token"))).toEqual({
      protocol: "h2",
      status: 200,
      goaway: false,
    });
  });

  it.each([
    ["without a token", anonymous],
    ["with a token the server does not accept", rejected],
  ])("over HTTP/2, straight from the API server, %s", async (_case, { token, status, reason }) => {
    const error = await createClient({ baseUrl: inject("apiServer"), token })
      .resource(pods)
      .list({ namespace: "kube-system" })
      .catch((e: unknown) => e);
    if (hidesUnauthenticatedAnswers) {
      expect(error).toBeInstanceOf(TypeError);
      expect((error as TypeError).message).toBe("Load failed");
    } else {
      expect(error).toBeInstanceOf(ApiError);
      expect(error).toMatchObject({ status, reason });
    }
  });

  it.each([
    ["without a token", anonymous],
    ["with a token the server does not accept", rejected],
  ])("over HTTP/1.1, through a proxy, %s, in every browser", async (_case, details) => {
    const { token, status, reason } = details;
    const error = await createClient({ baseUrl: inject("apiServerOverHttp1"), token })
      .resource(pods)
      .list({ namespace: "kube-system" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status, reason });
  });

  it("passes through the proxy untouched when the token is valid", async () => {
    const list = await createClient({
      baseUrl: inject("apiServerOverHttp1"),
      token: inject("token"),
    })
      .resource(pods)
      .list({ namespace: "kube-system" });
    expect(list.items.length).toBeGreaterThan(0);
  });
});
