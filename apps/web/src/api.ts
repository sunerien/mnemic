import { localMode } from "./local-session.js";
import { createApiClient } from "@mnemic/shared";

/** Token 只在调用方持有的 client 闭包中；不从 Web Storage/构建环境读取凭据。 */
export function createWebApi(token: string) {
  const baseUrl = localMode
    ? "http://127.0.0.1:3000"
    : (import.meta.env.VITE_API_BASE_URL ?? "http://localhost:3000");
  const api = createApiClient({
    baseUrl,
    token,
  });
  async function localRequest<T>(path: string, body?: unknown): Promise<T> {
    if (!localMode) throw Error("Local setup disabled");
    const response = await fetch(baseUrl + path, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      cache: "no-store",
      headers: {
        authorization: "Bearer " + token,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw Error(response.status === 409 ? "conflict" : "local request failed");
    return (await response.json()) as T;
  }
  return {
    ...api,
    exchangeTicket: () => localRequest<{ session: string }>("/local/session", {}),
    localProjects: () => localRequest<LocalProject[]>("/local/projects"),
    createLocalProject: (name: string) => localRequest<LocalProject>("/local/projects", { name }),
    createLocalProvider: async (input: {
      name: string;
      base_url: string;
      api_key: string;
      models: Record<string, string>;
    }) => {
      await localRequest("/providers", { ...input, protocol: "openai-compatible" });
    },
  };
}
export type LocalProject = { id: string; name: string };
export type WebApi = ReturnType<typeof createWebApi>;
