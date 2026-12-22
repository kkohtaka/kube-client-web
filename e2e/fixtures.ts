import { inject } from "vitest";
import { server } from "vitest/browser";
import {
  createClient,
  defineResource,
  type KubeClient,
  type KubeObject,
  type ObjectMeta,
} from "../src/index.ts";

/**
 * WebKit, as Playwright ships it for Linux, fails requests that the API server
 * does not authenticate with a network error (`TypeError: Load failed`)
 * instead of showing the 401 or 403 answer. Other error answers arrive as
 * usual. The cause: over HTTP/2 the API server sends GOAWAY and closes the
 * connection after such an answer, and WebKit then drops the answer; over
 * HTTP/1.1 it shows it. e2e/unauthenticated.test.ts keeps that comparison.
 * Safari, with Apple's network stack, has not been checked yet (#25).
 */
export const hidesUnauthenticatedAnswers: boolean = server.browser === "webkit";

/** Namespace the test identity may write to. */
export const namespace = "kube-client-web-e2e";

export function client(): KubeClient {
  return createClient({ baseUrl: inject("apiServer"), token: inject("token") });
}

/** A name that does not collide with leftovers from earlier runs. */
export function uniqueName(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export interface Pod extends KubeObject {
  metadata?: ObjectMeta;
  spec?: {
    restartPolicy?: string;
    terminationGracePeriodSeconds?: number;
    containers: {
      name: string;
      image: string;
      imagePullPolicy?: string;
      command?: string[];
      stdin?: boolean;
    }[];
  };
  status?: { phase?: string };
}

export interface ConfigMap extends KubeObject {
  metadata?: ObjectMeta;
  data?: Record<string, string>;
}

export interface Deployment extends KubeObject {
  metadata?: ObjectMeta;
  spec?: {
    replicas?: number;
    selector: { matchLabels: Record<string, string> };
    template: { metadata: { labels: Record<string, string> }; spec: Pod["spec"] };
  };
}

export interface Widget extends KubeObject {
  metadata?: ObjectMeta;
  spec?: { size?: number };
  status?: { ready?: boolean };
}

export const pods = defineResource<Pod>({ version: "v1", resource: "pods", namespaced: true });
export const namespaces = defineResource({
  version: "v1",
  resource: "namespaces",
  namespaced: false,
});
export const configMaps = defineResource<ConfigMap>({
  version: "v1",
  resource: "configmaps",
  namespaced: true,
});
export const deployments = defineResource<Deployment>({
  group: "apps",
  version: "v1",
  resource: "deployments",
  namespaced: true,
});
export const widgets = defineResource<Widget>({
  group: "e2e.kube-client-web.test",
  version: "v1",
  resource: "widgets",
  namespaced: true,
});

/**
 * A pod spec that runs a shell script, in an image the node already has. The
 * image has a shell and nothing to wait with, so scripts pause by reading
 * from a standard input that never delivers anything: `read -t <seconds>`.
 */
export function shell(script: string): NonNullable<Pod["spec"]> {
  return {
    restartPolicy: "Never",
    terminationGracePeriodSeconds: 0,
    containers: [
      {
        name: "main",
        image: inject("shellImage"),
        imagePullPolicy: "Never",
        command: ["sh", "-c", script],
        stdin: true,
      },
    ],
  };
}

/** Polls until the condition holds, so a failure names the state that was never reached. */
export async function eventually(
  condition: () => boolean,
  what: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
