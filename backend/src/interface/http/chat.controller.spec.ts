import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { StreamChatUseCase } from "@application/chat/stream-chat.use-case";
import { Conversation } from "@domain/conversation.entity";
import type { Message } from "@domain/message.entity";
import type { ChatPrompt, TokenChunk } from "@domain/ports/chat-llm-provider.port";
import type { ConversationRepository } from "@domain/ports/conversation-repository.port";
import { ChatController } from "@interface/http/chat.controller";
import type { AuthUser } from "@interface/http/current-user.decorator";
import type { Response } from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

const USER = { id: "user-1" } as AuthUser;

/** A model that writes `text`, then goes on until it is told to stop. */
function endlessModel(text: string) {
  const seen: { signal?: AbortSignal } = {};
  async function* stream(_prompt: ChatPrompt, signal: AbortSignal): AsyncIterable<TokenChunk> {
    seen.signal = signal;
    if (text) yield { delta: text };
    await new Promise<void>((resolve) => {
      if (signal.aborted) resolve();
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  }
  return { seen, provider: { stream } };
}

/** The controller behind a real HTTP server: only a real socket tells when a client leaves. */
async function serve(provider: { stream(prompt: ChatPrompt, signal: AbortSignal): AsyncIterable<TokenChunk> }) {
  const saved: Message[] = [];
  const conversation = Conversation.create(USER.id);
  const repository = {
    findWithMessages: async () => conversation,
    addMessage: async (message: Message) => void saved.push(message),
    updateTitle: async () => undefined,
  } as unknown as ConversationRepository;
  const controller = new ChatController(new StreamChatUseCase(repository, provider));

  const server = createServer(async (req, res) => {
    // The body is read before the handler runs, as Nest does.
    for await (const _chunk of req);
    const dto = { conversationId: conversation.id, content: "hello" };
    await controller.stream(USER, dto, res as Response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, saved, port: (server.address() as AddressInfo).port };
}

/** Posts a message, and leaves as soon as `text` has arrived. */
function leaveAfter(port: number, text: string) {
  return new Promise<void>((resolve, reject) => {
    const client = request({ port, host: "127.0.0.1", method: "POST" }, (res) => {
      let received = "";
      res.on("error", () => undefined);
      res.on("data", (chunk) => {
        received += chunk;
        if (!received.includes(text)) return;
        client.destroy();
        resolve();
      });
    });
    client.on("error", reject);
    client.end("{}");
  });
}

describe("ChatController, when the client leaves in the middle of a reply", () => {
  let server: Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });

  it("stops the model, and keeps the text already written", async () => {
    const model = endlessModel("Hello");
    const app = await serve(model.provider);
    server = app.server;

    await leaveAfter(app.port, "Hello");

    await vi.waitFor(() => expect(model.seen.signal?.aborted).toBe(true));
    await vi.waitFor(() => expect(app.saved).toHaveLength(2));
    expect(app.saved[1]).toMatchObject({ role: "assistant", content: "Hello", status: "complete" });
  });

  it("keeps the text as complete when the model throws because it was stopped", async () => {
    const { seen, provider } = endlessModel("Hello");
    async function* stream(prompt: ChatPrompt, signal: AbortSignal): AsyncIterable<TokenChunk> {
      yield* provider.stream(prompt, signal);
      signal.throwIfAborted();
    }
    const app = await serve({ stream });
    server = app.server;

    await leaveAfter(app.port, "Hello");

    await vi.waitFor(() => expect(app.saved).toHaveLength(2));
    expect(seen.signal?.aborted).toBe(true);
    expect(app.saved[1]).toMatchObject({ content: "Hello", status: "complete" });
  });

  it("saves no empty reply when it leaves before the first word", async () => {
    const model = endlessModel("");
    const app = await serve(model.provider);
    server = app.server;

    await leaveAfter(app.port, "event: open");

    await vi.waitFor(() => expect(model.seen.signal?.aborted).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(app.saved.map(({ role }) => role)).toEqual(["user"]);
  });
});
