import {
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  type AnyThreadChannel,
  type ChatInputCommandInteraction,
  type ForumChannel,
} from "discord.js";
import { forums, posts } from "../db.js";
import { logWarning } from "../sync.js";
import {
  CLOSE_TAG_NAMES,
  Colors,
  ComponentIds,
  hasComponent,
  reactivateButton,
  reopenNoticeLines,
  STATUS_TAGS,
} from "./util.js";

/** Tags that mean a post was closed. Pending isn't one: it's an open issue on a post that may only be idle. */
const CLOSED_TAG_NAMES = [...CLOSE_TAG_NAMES, STATUS_TAGS.ADDED, STATUS_TAGS.REJECTED].map((name) => name.toLowerCase());

/** How far back to look for the closing message. Closed posts are locked, so only staff can have written after it. */
const NOTICE_SEARCH_DEPTH = 25;

type Outcome = "ok" | "locked" | "noticed" | "failed";

/**
 * `/lock-closed`: makes sure every closed post in this server's support forums is locked and has a message
 * with the Reactivate button, so its author or staff can still reopen it. Posts closed before closing started
 * locking them get both. Posts Discord archived only for being idle are left alone.
 */
export async function handleLockClosedCommand(interaction: ChatInputCommandInteraction<"cached">) {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const supportForums: ForumChannel[] = [];
  for (const forum of forums.list(interaction.guildId)) {
    if (forum.kind !== "support") continue;
    const channel = await interaction.guild.channels.fetch(forum.channelId).catch(() => null);
    if (channel?.type === ChannelType.GuildForum) supportForums.push(channel);
  }
  if (supportForums.length === 0) {
    await interaction.editReply("There are no support forums set up. Add one with `/setup forum add`.");
    return;
  }

  const closed: AnyThreadChannel[] = [];
  for (const forum of supportForums) closed.push(...(await closedPosts(forum)));
  if (closed.length === 0) {
    await interaction.editReply("There are no closed support posts.");
    return;
  }

  await interaction.editReply(`Checking ${closed.length} closed ${closed.length === 1 ? "post" : "posts"}…`);
  const counts: Record<Outcome, number> = { ok: 0, locked: 0, noticed: 0, failed: 0 };
  for (const [index, thread] of closed.entries()) {
    counts[await secureClosedPost(thread, interaction.user.username)]++;
    if ((index + 1) % 25 === 0) {
      await interaction.editReply(`Checking closed posts… ${index + 1}/${closed.length}`).catch(() => {});
    }
  }

  const lines = [`🔒 Checked **${closed.length}** closed support ${closed.length === 1 ? "post" : "posts"}.`];
  if (counts.noticed) lines.push(`Added the reopen message to **${counts.noticed}** and locked them.`);
  if (counts.locked) lines.push(`Locked **${counts.locked}** that already had it.`);
  if (counts.ok) lines.push(`**${counts.ok}** were already locked with the message.`);
  if (counts.failed) lines.push(`**${counts.failed}** couldn't be updated; see the bot logs.`);
  const summary = lines.join("\n");
  // The interaction token lasts 15 minutes; a very large backlog can outlast it.
  await interaction.editReply(summary).catch(() => interaction.channel?.send(summary).catch(logWarning("report /lock-closed")));
}

/**
 * Posts in a forum to check: every locked post, open or archived, plus archived posts that were closed
 * (by the bot or with a closing tag) but not locked yet.
 */
async function closedPosts(forum: ForumChannel) {
  const closedTagIds = forum.availableTags
    .filter((tag) => CLOSED_TAG_NAMES.includes(tag.name.toLowerCase()))
    .map((tag) => tag.id);
  const isClosed = (thread: AnyThreadChannel) =>
    thread.locked ||
    Boolean(posts.get(thread.id)?.closedAt) ||
    thread.appliedTags.some((id) => closedTagIds.includes(id));

  const found: AnyThreadChannel[] = [];
  // Locked posts can still be open, e.g. after staff replied in one.
  const active = await forum.threads.fetchActive();
  for (const thread of active.threads.values()) {
    if (thread.parentId === forum.id && thread.locked) found.push(thread);
  }

  // Archived posts come newest-archived first, 100 per page.
  let before: Date | undefined;
  while (true) {
    const page = await forum.threads.fetchArchived({ before, limit: 100 });
    const list = [...page.threads.values()];
    found.push(...list.filter(isClosed));
    const oldest = list.at(-1)?.archiveTimestamp;
    if (!page.hasMore || !oldest) break;
    before = new Date(oldest);
  }
  return found;
}

/** Whether the post's recent messages include one of the bot's with the Reactivate button. */
async function hasReopenNotice(thread: AnyThreadChannel) {
  const messages = await thread.messages.fetch({ limit: NOTICE_SEARCH_DEPTH });
  return messages.some(
    (message) => message.author.id === thread.client.user.id && hasComponent(message, ComponentIds.reactivate),
  );
}

/** Makes sure a post is locked and has the reopen message, leaving it archived or open as it was. */
async function secureClosedPost(thread: AnyThreadChannel, actor: string): Promise<Outcome> {
  const reason = `Closed posts locked by ${actor}`;
  const wasArchived = thread.archived ?? false;
  try {
    if (await hasReopenNotice(thread)) {
      if (thread.locked) return "ok";
      if (wasArchived) await lockArchived(thread, reason);
      else await thread.edit({ locked: true, reason });
      return "locked";
    }

    // Posting needs the post open; staff permissions let the bot reopen it even if it's locked.
    if (wasArchived) await thread.setArchived(false, reason);
    await thread.send({
      embeds: [
        new EmbedBuilder()
          .setColor(Colors.muted)
          .setTitle("🔒 This post is closed")
          .setDescription(reopenNoticeLines(thread).join("\n")),
      ],
      components: [reactivateButton()],
      allowedMentions: { parse: [] },
    });
    await thread.edit({ locked: true, archived: wasArchived, reason });
    return "noticed";
  } catch (error) {
    logWarning(`secure closed post ${thread.id}`)(error);
    // Don't leave a post we reopened open.
    if (wasArchived && !thread.archived) await thread.edit({ locked: true, archived: true, reason }).catch(() => {});
    return "failed";
  }
}

/** Locks an archived post and leaves it archived. */
async function lockArchived(thread: AnyThreadChannel, reason: string) {
  try {
    await thread.edit({ locked: true, reason });
  } catch {
    // Some archived threads only accept edits that reopen them; reopen, then lock and close again in one request.
    await thread.setArchived(false, reason);
    await thread.edit({ locked: true, archived: true, reason });
  }
}
