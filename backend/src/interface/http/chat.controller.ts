import { Body, Controller, Post, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { StreamChatUseCase } from "@application/chat/stream-chat.use-case";
import { SendMessageDto } from "@application/dto/send-message.dto";
import { CsrfGuard } from "@interface/http/csrf.guard";
import { AuthUser, CurrentUser } from "@interface/http/current-user.decorator";
import { SessionAuthGuard } from "@interface/http/session-auth.guard";
import { writeSse } from "@interface/http/sse-writer";

@Controller("chat")
@UseGuards(SessionAuthGuard, CsrfGuard)
export class ChatController {
  constructor(private readonly streamChat: StreamChatUseCase) {}

  /**
   * Send a message in a conversation and stream the assistant reply as SSE.
   * `start()` runs first (ownership check + persist the user message); if it
   * throws we get a clean HTTP error. Only then do we begin writing the stream.
   * A client disconnect (stop button) aborts the provider via AbortController.
   * It is the response that tells it: the request's `close` comes as soon as its
   * body is read, long before the client leaves.
   */
  @Post("stream")
  async stream(
    @CurrentUser() user: AuthUser,
    @Body() dto: SendMessageDto,
    @Res() res: Response,
  ): Promise<void> {
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abort.abort();
    });

    const turn = await this.streamChat.start({
      userId: user.id,
      conversationId: dto.conversationId,
      content: dto.content,
    });

    await writeSse(res, this.streamChat.stream(turn, abort.signal), {
      userMessageId: turn.userMessage.id,
      assistantMessageId: turn.assistant.id,
    });
  }
}
