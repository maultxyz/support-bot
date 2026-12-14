import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  StringSelectMenuBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type MessageActionRowComponentBuilder,
  type ModalSubmitInteraction,
  type StringSelectMenuInteraction,
  type User,
  type UserContextMenuCommandInteraction,
} from "discord.js";
import { posts, userNotes, type Post, type UserNote } from "../db.js";
import { SyncError } from "../sync.js";
import { INACTIVE_REASON } from "../tracking.js";
import { Colors, ComponentIds, isStaff, KIND_LABEL, RESOLVE_REASONS, truncate, type ResolveReason } from "./util.js";

const MAX_NOTE = 1000;
/** Discord's limit for an embed description. */
const MAX_DESCRIPTION = 4096;
/** Notes offered in the delete menu: Discord's limit for one select menu. */
const MENU_SIZE = 25;
/** Posts listed in the member's history. */
const HISTORY_SIZE = 8;

const id = (...parts: (string | number)[]) => `${ComponentIds.notes}${parts.join(":")}`;
type Row = ActionRowBuilder<MessageActionRowComponentBuilder>;

const DENIED = "Only staff can use notes.";

/** `/notes user [add]`: adds a note if given, then shows the member's notes. Callers check that the user is staff. */
export async function handleNotesCommand(interaction: ChatInputCommandInteraction<"cached">) {
  const user = interaction.options.getUser("user", true);
  const text = interaction.options.getString("add")?.trim();
  let status: string | undefined;
  if (text) {
    userNotes.add(interaction.guildId, user.id, text, interaction.user.id);
    status = "✅ Note added.";
  }
  await interaction.reply({ ...notesView(interaction.guildId, user, status), flags: MessageFlags.Ephemeral });
}

/** "View notes" in a member's right-click menu. Callers check that the user is staff. */
export async function handleNotesContextMenu(interaction: UserContextMenuCommandInteraction<"cached">) {
  await interaction.reply({ ...notesView(interaction.guildId, interaction.targetUser), flags: MessageFlags.Ephemeral });
}

/** The member's posts in the managed forums, newest first: how many, and the latest few with how each ended. */
function historyEmbed(guildId: string, userId: string) {
  const history = posts.byAuthor(guildId, userId);
  const embed = new EmbedBuilder().setColor(Colors.muted).setTitle("🗂️ Post history");
  if (history.length === 0) return embed.setDescription("No posts since the bot started tracking them.");

  const open = history.filter((post) => post.closedAt === null).length;
  const lines = history.slice(0, HISTORY_SIZE).map(historyLine);
  const older = history.length - lines.length;
  if (older) lines.push(`-# …and ${older} older.`);
  return embed.setDescription(
    `**${history.length}** ${history.length === 1 ? "post" : "posts"} · ${open} open · ${history.length - open} closed\n\n` +
      lines.join("\n"),
  );
}

function historyLine(post: Post) {
  const outcome =
    post.closedAt === null
      ? "open"
      : post.closeReason === INACTIVE_REASON
        ? "closed as inactive"
        : `closed as ${RESOLVE_REASONS[post.closeReason as ResolveReason]?.label ?? "resolved"}`;
  const handler = post.claimedBy ? ` · handled by <@${post.claimedBy}>` : "";
  return `<#${post.threadId}> · ${KIND_LABEL[post.kind]} · <t:${Math.floor(post.createdAt / 1000)}:d> · ${outcome}${handler}`;
}

/**
 * A member's notes, newest first, with buttons to add or delete one, followed by their post history.
 * Replies are ephemeral: only the caller sees them.
 */
function notesView(guildId: string, user: Pick<User, "id" | "username">, status?: string) {
  const notes = userNotes.list(guildId, user.id);

  const embed = new EmbedBuilder()
    .setColor(Colors.brand)
    .setTitle(truncate(`📝 Notes on ${user.username}`, 256))
    .setFooter({ text: `User ID ${user.id} · Only staff can see these notes` });

  if (notes.length === 0) {
    embed.setDescription(`<@${user.id}> has no notes yet. Press **Add note** to write one.`);
  } else {
    // Newest first, as many as fit in one embed.
    const lines: string[] = [];
    let length = 0;
    for (const note of notes) {
      const line = noteLine(note);
      if (length + line.length + 2 > MAX_DESCRIPTION - 100) break;
      lines.push(line);
      length += line.length + 2;
    }
    const hidden = notes.length - lines.length;
    if (hidden) lines.push(`-# …and ${hidden} older ${hidden === 1 ? "note" : "notes"} that don't fit here.`);
    embed.setDescription(`About <@${user.id}>: **${notes.length}** ${notes.length === 1 ? "note" : "notes"}\n\n${lines.join("\n\n")}`);
  }

  const rows: Row[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder().setCustomId(id("add", user.id)).setLabel("Add note").setEmoji("➕").setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId(id("refresh", user.id)).setLabel("Refresh").setEmoji("🔄").setStyle(ButtonStyle.Secondary),
    ),
  ];
  if (notes.length) {
    rows.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new StringSelectMenuBuilder()
          .setCustomId(id("pick", user.id))
          .setPlaceholder("🗑️ Delete a note…")
          .addOptions(
            notes.slice(0, MENU_SIZE).map((note) => ({
              label: truncate(`#${note.id}: ${note.note.replace(/\s+/g, " ")}`, 100),
              description: truncate(`Added ${new Date(note.createdAt).toISOString().slice(0, 10)}`, 100),
              value: String(note.id),
            })),
          ),
      ),
    );
  }

  return { content: status ?? "", embeds: [embed, historyEmbed(guildId, user.id)], components: rows };
}

function noteLine(note: UserNote) {
  const when = Math.floor(note.createdAt / 1000);
  return `**#${note.id}** · <t:${when}:f> by <@${note.createdBy}>\n${note.note}`;
}

/** The member a button or form is about, from its custom ID. Falls back to the ID when they're not cached. */
async function resolveUser(interaction: { client: ButtonInteraction["client"] }, userId: string) {
  const user = await interaction.client.users.fetch(userId).catch(() => null);
  return user ?? { id: userId, username: userId };
}

function requireNote(guildId: string, userId: string, noteId: string | number) {
  const note = userNotes.get(guildId, Number(noteId));
  if (!note || note.userId !== userId) throw new SyncError("That note no longer exists. Run `/notes` again to see the current list.");
  return note;
}

/** Buttons and the delete menu under `/notes`. */
export async function handleNotesComponent(
  interaction: ButtonInteraction<"cached"> | StringSelectMenuInteraction<"cached">,
) {
  if (!isStaff(interaction)) throw new SyncError(DENIED);
  const [action, userId, arg] = interaction.customId.slice(ComponentIds.notes.length).split(":");
  if (!userId) return;
  const { guildId } = interaction;

  switch (action) {
    case "add":
      return interaction.showModal(
        new ModalBuilder()
          .setCustomId(id("form", userId))
          .setTitle("Add a note")
          .addLabelComponents(
            new LabelBuilder()
              .setLabel("Note")
              .setDescription("Only staff can see it.")
              .setTextInputComponent(
                new TextInputBuilder()
                  .setCustomId("note")
                  .setStyle(TextInputStyle.Paragraph)
                  .setMaxLength(MAX_NOTE)
                  .setRequired(true),
              ),
          ),
      );
    case "refresh":
      return interaction.update(notesView(guildId, await resolveUser(interaction, userId)));
    case "pick": {
      if (!interaction.isStringSelectMenu()) return;
      const note = requireNote(guildId, userId, interaction.values[0]!);
      return interaction.update({
        content: `Delete note **#${note.id}**? This can't be undone.`,
        embeds: [new EmbedBuilder().setColor(Colors.danger).setDescription(noteLine(note))],
        components: [
          new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
            new ButtonBuilder().setCustomId(id("delete", userId, note.id)).setLabel("Delete").setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(id("refresh", userId)).setLabel("Keep it").setStyle(ButtonStyle.Secondary),
          ),
        ],
      });
    }
    case "delete": {
      const note = requireNote(guildId, userId, arg!);
      userNotes.remove(guildId, note.id);
      return interaction.update(notesView(guildId, await resolveUser(interaction, userId), `🗑️ Deleted note **#${note.id}**.`));
    }
  }
}

/** The "Add note" form. */
export async function handleNotesModal(interaction: ModalSubmitInteraction<"cached">) {
  if (!isStaff(interaction)) throw new SyncError(DENIED);
  const [action, userId] = interaction.customId.slice(ComponentIds.notes.length).split(":");
  if (action !== "form" || !userId) return;

  const text = interaction.fields.getTextInputValue("note").trim();
  if (!text) throw new SyncError("The note was empty, so nothing was saved.");
  userNotes.add(interaction.guildId, userId, text, interaction.user.id);

  const view = notesView(interaction.guildId, await resolveUser(interaction, userId), "✅ Note added.");
  if (interaction.isFromMessage()) await interaction.update(view);
  else await interaction.reply({ ...view, flags: MessageFlags.Ephemeral });
}
