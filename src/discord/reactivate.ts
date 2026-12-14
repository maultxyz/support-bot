import {
  EmbedBuilder,
  MessageFlags,
  type AnyThreadChannel,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type User,
} from "discord.js";
import { posts } from "../db.js";
import { SyncError } from "../sync.js";
import { reactivatePost } from "../tracking.js";
import { asForumThread, canManagePost, Colors, ComponentIds, truncate, withoutComponent } from "./util.js";

const NOT_ALLOWED = "Only the person who opened a post or staff can reactivate it.";

/** Titles of closed posts, so suggestions don't refetch each post on every keystroke. */
const postNames = new Map<string, string>();

/** Whether a post is closed. Posts closed before the bot tracked them have no record, but are locked. */
function isClosedPost(thread: AnyThreadChannel) {
  return Boolean(posts.get(thread.id)?.closedAt) || Boolean(thread.locked);
}

/** Reopens a closed post (which also drops its Reactivate button) and says so in it. */
async function reopen(thread: AnyThreadChannel, actor: User) {
  await reactivatePost(thread, actor);
  postNames.delete(thread.id);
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
  if (!canManagePost(interaction, thread)) throw new SyncError(NOT_ALLOWED);
  if (!isClosedPost(thread)) throw new SyncError(`${thread} isn't closed.`);

  await reopen(thread, interaction.user);
  await interaction.editReply(`🔄 Reactivated ${thread}.`);
}

/**
 * The "Reactivate" button on a closed post. Closed posts are locked, and Discord only lets members with
 * Manage Threads press buttons in a locked post, so in practice this is for staff; authors use `/reactivate`.
 */
export async function handleReactivateButton(interaction: ButtonInteraction) {
  const context = asForumThread(interaction.channel);
  if (!context) throw new SyncError("Use this inside a post in the support or feature-request forum.");
  const { thread } = context;
  if (!canManagePost(interaction, thread)) throw new SyncError(NOT_ALLOWED);

  const components = withoutComponent(interaction.message, ComponentIds.reactivate);
  await interaction.deferUpdate();

  // Already reopened, e.g. by staff.
  if (!isClosedPost(thread)) {
    await interaction.followUp({ content: "This post isn't closed anymore.", flags: MessageFlags.Ephemeral });
    // Messages in a closed post can't be edited, so the button only goes away if the post is open.
    if (!thread.archived) await interaction.editReply({ components }).catch(() => {});
    return;
  }

  await reopen(thread, interaction.user);
}
