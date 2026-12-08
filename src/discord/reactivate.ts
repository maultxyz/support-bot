import {
  EmbedBuilder,
  MessageFlags,
  type AnyThreadChannel,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type User,
} from "discord.js";
import { posts } from "../db.js";
import { SyncError } from "../sync.js";
import { reactivatePost } from "../tracking.js";
import { asForumThread, Colors, ComponentIds, hasComponent, isStaff, truncate, withoutComponent } from "./util.js";

/** How far back to look for the closing message when removing its button. */
const NOTICE_SEARCH_DEPTH = 25;

/** Titles of closed posts, so suggestions don't refetch each post on every keystroke. */
const postNames = new Map<string, string>();

/** Whether a post is closed. Posts closed before the bot tracked them have no record, but are locked. */
export function isClosedPost(thread: AnyThreadChannel) {
  return Boolean(posts.get(thread.id)?.closedAt) || Boolean(thread.locked);
}

/** Tells the post it was reopened. */
export async function announceReactivated(thread: AnyThreadChannel, actor: User) {
  await thread.send({
    embeds: [
      new EmbedBuilder()
        .setColor(Colors.success)
        .setTitle("🔄 Reactivated")
        .setDescription(`Reopened by ${actor}. The team will take another look.`),
    ],
    allowedMentions: { parse: [] },
  });
}

/** A post's ID from an autocomplete choice, a pasted link to the post, or a channel mention. */
function parsePostId(input: string) {
  const text = input.trim();
  return /^(?:<#)?(\d{17,20})>?$/.exec(text)?.[1] ?? /channels\/\d+\/(\d{17,20})/.exec(text)?.[1] ?? null;
}

/** Suggests the member's own closed posts, most recently closed first. */
export async function handleReactivateAutocomplete(interaction: AutocompleteInteraction<"cached">) {
  const typed = interaction.options.getFocused().trim().toLowerCase();
  const closed = posts.closedBy(interaction.guildId, interaction.user.id);

  const named = await Promise.all(
    closed.map(async (post) => {
      let name = postNames.get(post.threadId);
      if (!name) {
        const thread = await interaction.client.channels.fetch(post.threadId).catch(() => null);
        if (!thread?.isThread()) return null;
        name = thread.name;
        postNames.set(post.threadId, name);
      }
      return { name: truncate(name, 100), value: post.threadId };
    }),
  );

  await interaction.respond(
    named.filter((choice) => choice !== null).filter((choice) => choice.name.toLowerCase().includes(typed)),
  );
}

/**
 * `/reactivate`: reopens a closed post from outside it. Closed posts are locked, and Discord doesn't let
 * members without Manage Threads press buttons or write in a locked post, so this is how an author reopens theirs.
 */
export async function handleReactivateCommand(interaction: ChatInputCommandInteraction<"cached">) {
  const threadId = parsePostId(interaction.options.getString("post", true));
  if (!threadId) throw new SyncError("Pick one of your closed posts from the suggestions, or paste a link to the post.");

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const channel = await interaction.client.channels.fetch(threadId).catch(() => null);
  const context = asForumThread(channel);
  if (!context || context.thread.guildId !== interaction.guildId) {
    throw new SyncError("That isn't a post in this server's support or feature-request forums.");
  }

  const { thread } = context;
  if (!isStaff(interaction) && interaction.user.id !== thread.ownerId) {
    throw new SyncError("Only the person who opened a post or staff can reactivate it.");
  }
  if (!isClosedPost(thread)) throw new SyncError(`${thread} isn't closed.`);

  await reactivatePost(thread, interaction.user);
  postNames.delete(thread.id);
  await removeReactivateButton(thread);
  await announceReactivated(thread, interaction.user);
  await interaction.editReply(`🔄 Reactivated ${thread}.`);
}

/** Drops the Reactivate button from the post's closing message, now that the post is open again. */
async function removeReactivateButton(thread: AnyThreadChannel) {
  const messages = await thread.messages.fetch({ limit: NOTICE_SEARCH_DEPTH }).catch(() => null);
  const notice = messages?.find(
    (message) => message.author.id === thread.client.user.id && hasComponent(message, ComponentIds.reactivate),
  );
  await notice?.edit({ components: withoutComponent(notice, ComponentIds.reactivate) }).catch(() => {});
}
