/**
 * Real GramJS adapter for the remote worker (Node). Uses a USER session string
 * (TELEGRAM_SESSION_STRING secret) — the same account model the app uses.
 * Bot tokens are not used: uploads go to the account's TeleDrive storage channel.
 */

import { TelegramClient, Api } from "telegram";
import { StringSession } from "telegram/sessions";
import bigInt from "big-integer";
import { canonicalChannelId } from "../lib/telegram/peerId";
import type { TelegramRequestFactory, TransferClient } from "./transfer";

export interface TelegramCredentials {
  apiId: number;
  apiHash: string;
  sessionString: string;
}

export async function connectTelegram(creds: TelegramCredentials): Promise<TelegramClient> {
  if (!creds.sessionString.trim()) throw new Error("TELEGRAM_SESSION_STRING is empty.");
  const client = new TelegramClient(new StringSession(creds.sessionString.trim()), creds.apiId, creds.apiHash, {
    connectionRetries: 5,
    deviceModel: "TeleDrive Worker",
    appVersion: "0.1.7",
    systemVersion: "GitHub Actions",
  });
  await client.connect();
  if (!(await client.checkAuthorization())) {
    throw new Error("The Telegram session is not authorized. Create a new session string and update TELEGRAM_SESSION_STRING.");
  }
  return client;
}

/** Makes sure the channel is in the dialog cache so the account can address it. */
export async function resolveChannelPeer(client: TelegramClient, channelId: string): Promise<string> {
  const canonical = canonicalChannelId(channelId);
  await client.getDialogs({ limit: 500 });
  try {
    await client.getInputEntity(canonical);
  } catch (err) {
    throw new Error(
      `The TeleDrive storage channel ${canonical} is not reachable by this Telegram session (${String((err as Error).message).slice(0, 160)}).`
    );
  }
  return canonical;
}

export const telegramRequests: TelegramRequestFactory = {
  saveBigFilePart: (a) =>
    new Api.upload.SaveBigFilePart({
      fileId: bigInt(a.fileId),
      filePart: a.filePart,
      fileTotalParts: a.fileTotalParts,
      bytes: Buffer.from(a.bytes),
    }),
  inputFileBig: (a) => new Api.InputFileBig({ id: bigInt(a.fileId), parts: a.parts, name: a.name }),
};

/** Adapts a GramJS client to the engine's TransferClient surface. */
export function asTransferClient(client: TelegramClient): TransferClient {
  return {
    invoke: (req: unknown) => client.invoke(req as any),
    sendFile: (peer: string, options: Record<string, unknown>) => client.sendFile(peer, options as any),
    getMessages: async (peer: string, options: Record<string, unknown>) => {
      const msgs = await client.getMessages(peer, options as any);
      return msgs.map((m: any) => ({
        id: m.id,
        media: m.media?.document
          ? { document: { size: Number(m.media.document.size?.toString?.() ?? m.media.document.size) } }
          : undefined,
      }));
    },
    deleteMessages: (peer: string, ids: number[]) => client.deleteMessages(peer, ids, { revoke: true }),
  };
}
