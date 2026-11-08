import { ChannelType, MessageFlags, type AnyThreadChannel, type ChatInputCommandInteraction, type ForumChannel } from "discord.js";
import { forums, posts } from "../db.js";
import { logWarning } from "../sync.js";
import { CLOSE_TAG_NAMES, STATUS_TAGS } from "./util.js";

/** Tags that mean a post was closed. Pending isn't one: it's an open issue on a post that may only be idle. */
const CLOSED_TAG_NAMES = [...CLOSE_TAG_NAMES, STATUS_TAGS.ADDED, STATUS_TAGS.REJECTED].map((name) => name.toLowerCase());

/**
 * `/lock-closed`: locks closed posts in this server's support forums that aren't locked yet, i.e. those
 * closed before closing started to lock them. Posts Discord archived only for being idle are left alone.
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
  for (const forum of supportForums) closed.push(...(await closedUnlockedPosts(forum)));
  if (closed.length === 0) {
    await interaction.editReply("Every closed support post is already locked.");
    return;
  }

  await interaction.editReply(`Locking ${closed.length} closed ${closed.length === 1 ? "post" : "posts"}…`);
  let locked = 0;
  for (const thread of closed) {
    if (await lockClosedPost(thread, interaction.user.username)) locked++;
    if (locked % 25 === 0 && locked > 0) {
      await interaction.editReply(`Locking closed posts… ${locked}/${closed.length}`).catch(() => {});
    }
  }

  const failed = closed.length - locked;
  const summary =
    `🔒 Locked **${locked}** closed support ${locked === 1 ? "post" : "posts"}.` +
    (failed ? ` ${failed} couldn't be locked; see the bot logs.` : "");
  // The interaction token lasts 15 minutes; a very large backlog can outlast it.
  await interaction.editReply(summary).catch(() => interaction.channel?.send(summary).catch(logWarning("report /lock-closed")));
}

/** Archived posts in a forum that were closed (by the bot or with a closing tag) but aren't locked. */
async function closedUnlockedPosts(forum: ForumChannel) {
  const closedTagIds = forum.availableTags
    .filter((tag) => CLOSED_TAG_NAMES.includes(tag.name.toLowerCase()))
    .map((tag) => tag.id);
  const isClosed = (thread: AnyThreadChannel) =>
    Boolean(posts.get(thread.id)?.closedAt) || thread.appliedTags.some((id) => closedTagIds.includes(id));

  const found: AnyThreadChannel[] = [];
  // Archived posts come newest-archived first, 100 per page.
  let before: Date | undefined;
  while (true) {
    const page = await forum.threads.fetchArchived({ before, limit: 100 });
    const list = [...page.threads.values()];
    found.push(...list.filter((thread) => !thread.locked && isClosed(thread)));
    const oldest = list.at(-1)?.archiveTimestamp;
    if (!page.hasMore || !oldest) break;
    before = new Date(oldest);
  }
  return found;
}

/** Locks an archived post and leaves it archived. Returns false if Discord refused. */
async function lockClosedPost(thread: AnyThreadChannel, actor: string) {
  const reason = `Closed posts locked by ${actor}`;
  try {
    await thread.edit({ locked: true, reason });
    return true;
  } catch {
    // Some archived threads only accept edits that reopen them; reopen, then lock and close again in one request.
    try {
      await thread.setArchived(false, reason);
      await thread.edit({ locked: true, archived: true, reason });
      return true;
    } catch (error) {
      logWarning(`lock closed post ${thread.id}`)(error);
      return false;
    }
  }
}
