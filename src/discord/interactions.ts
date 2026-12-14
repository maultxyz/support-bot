import {
  EmbedBuilder,
  MessageFlags,
  type ButtonInteraction,
  type AnyThreadChannel,
  type BaseInteraction,
  type ChatInputCommandInteraction,
  type Interaction,
  type StringSelectMenuInteraction,
  type User,
} from "discord.js";
import type { IssueKind } from "../config.js";
import { links, posts } from "../db.js";
import { getIssue } from "../github.js";
import {
  assertUnlinked,
  createIssueForThread,
  linkExistingIssue,
  resolveThread,
  SyncError,
  unlinkThread,
} from "../sync.js";
import { handleAnnounceCommand, handleAnnounceComponent, handleAnnounceModal } from "./announce.js";
import { handleAddDetailsButton, handleDetailsModal } from "./details.js";
import { handleFaqAutocomplete, handleFaqMergeButton } from "./faq.js";
import { handleFaqCommand, handleFaqPanelComponent, handleFaqPanelModal } from "./faq-panel.js";
import { handleNotesCommand, handleNotesComponent, handleNotesContextMenu, handleNotesModal } from "./notes.js";
import { handleReactivateAutocomplete, handleReactivateButton, handleReactivateCommand } from "./reactivate.js";
import { handleDetailQuestionsModal, handleSetupCommand } from "./setup.js";
import { handleStatsCommand } from "./stats.js";
import {
  asForumThread,
  canManagePost,
  CLOSE_TAG_NAMES,
  closingNotice,
  ComponentIds,
  Colors,
  isStaff,
  KIND_LABEL,
  linkEmbed,
  RESOLVE_REASONS,
  resolveReasonPicker,
  setTopicTags,
  updateThread,
  WelcomeFields,
  withoutComponent,
  type ResolveReason,
} from "./util.js";

type ThreadInteraction = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction;

/** Commands only staff can run, and what everyone else is told. They're visible to all so staff roles can use them. */
const STAFF_COMMANDS: Record<
  string,
  { run: (interaction: ChatInputCommandInteraction<"cached">) => Promise<unknown>; denied: string }
> = {
  announce: { run: handleAnnounceCommand, denied: "Only staff can post announcements." },
  faq: { run: handleFaqCommand, denied: "Only staff can use the FAQ." },
  notes: { run: handleNotesCommand, denied: "Only staff can use notes." },
  stats: { run: handleStatsCommand, denied: "Only staff can see support stats." },
};

export async function handleInteraction(interaction: Interaction) {
  if (interaction.isAutocomplete()) {
    if (interaction.commandName === "faq" && interaction.inCachedGuild()) {
      // Suggestions that fail just come up empty; the command itself reports errors.
      await handleFaqAutocomplete(interaction).catch((error) => console.error("FAQ autocomplete failed:", error));
    } else if (interaction.commandName === "reactivate" && interaction.inCachedGuild()) {
      await handleReactivateAutocomplete(interaction).catch((error) =>
        console.error("Reactivate autocomplete failed:", error),
      );
    }
    return;
  }

  if (
    !interaction.isChatInputCommand() &&
    !interaction.isUserContextMenuCommand() &&
    !interaction.isButton() &&
    !interaction.isStringSelectMenu() &&
    !interaction.isModalSubmit()
  ) {
    return;
  }

  try {
    if (interaction.isModalSubmit()) {
      if (!interaction.inCachedGuild()) return;
      if (interaction.customId.startsWith(ComponentIds.announce)) await handleAnnounceModal(interaction);
      else if (interaction.customId === ComponentIds.detailsForm) await handleDetailsModal(interaction);
      else if (interaction.customId.startsWith(ComponentIds.setupDetails)) await handleDetailQuestionsModal(interaction);
      else if (interaction.customId.startsWith(ComponentIds.faqForm) || interaction.customId.startsWith(ComponentIds.faq)) {
        await handleFaqPanelModal(interaction);
      } else if (interaction.customId.startsWith(ComponentIds.notes)) await handleNotesModal(interaction);
    } else if (interaction.isUserContextMenuCommand()) {
      // "View notes" in a member's right-click menu, the only context menu command.
      if (!interaction.inCachedGuild()) return;
      requireStaff(interaction, STAFF_COMMANDS.notes!.denied);
      await handleNotesContextMenu(interaction);
    } else if (interaction.isChatInputCommand()) {
      const staffCommand = STAFF_COMMANDS[interaction.commandName];
      if (interaction.commandName === "issue") await handleIssueCommand(interaction);
      else if (interaction.commandName === "resolve") await handleResolve(interaction);
      else if (!interaction.inCachedGuild()) return;
      else if (interaction.commandName === "setup") await handleSetupCommand(interaction);
      else if (interaction.commandName === "reactivate") await handleReactivateCommand(interaction);
      else if (staffCommand) {
        requireStaff(interaction, staffCommand.denied);
        await staffCommand.run(interaction);
      }
    } else if (interaction.customId.startsWith(ComponentIds.announce)) {
      if (interaction.inCachedGuild()) await handleAnnounceComponent(interaction);
    } else if (interaction.customId === ComponentIds.faqAnswer) {
      // The button was retired; say what replaced it and take it off the old welcome message.
      await interaction.reply({
        content: "This button was retired. Staff can run `/faq` here and choose an `entry` instead.",
        flags: MessageFlags.Ephemeral,
      });
      await interaction.message
        .edit({ components: withoutComponent(interaction.message, ComponentIds.faqAnswer) })
        .catch(() => {});
    } else if (interaction.customId.startsWith(ComponentIds.faqMerge)) {
      if (interaction.isButton() && interaction.inCachedGuild()) await handleFaqMergeButton(interaction);
    } else if (interaction.customId.startsWith(ComponentIds.notes)) {
      if (interaction.inCachedGuild()) await handleNotesComponent(interaction);
    } else if (interaction.customId.startsWith(ComponentIds.faq)) {
      if (interaction.inCachedGuild()) await handleFaqPanelComponent(interaction);
    } else if (interaction.isStringSelectMenu()) {
      if (interaction.customId === ComponentIds.topics) await handleTopicSelect(interaction);
    } else if (interaction.customId === ComponentIds.addDetails) {
      await handleAddDetailsButton(interaction);
    } else if (interaction.customId === ComponentIds.createIssue) {
      await handleCreateButton(interaction);
    } else if (interaction.customId === ComponentIds.resolve) {
      await handleResolve(interaction);
    } else if (interaction.customId.startsWith(ComponentIds.resolveAs)) {
      await handleResolveAs(interaction);
    } else if (interaction.customId === ComponentIds.reactivate) {
      await handleReactivateButton(interaction);
    }
  } catch (error) {
    const content =
      error instanceof SyncError ? error.message : "Something went wrong. Please try again or check the bot logs.";
    if (!(error instanceof SyncError)) console.error("Interaction failed:", error);

    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content, embeds: [], components: [] }).catch(() => {});
    } else {
      await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
    }
  }
}

function requireForumThread(interaction: ThreadInteraction) {
  const context = asForumThread(interaction.channel);
  if (!context) throw new SyncError("Use this inside a post in the support or feature-request forum.");
  return context;
}

function requireStaff(interaction: BaseInteraction, message = "Only staff can manage GitHub issues.") {
  if (!isStaff(interaction)) throw new SyncError(message);
}

function requireRepo(repo: string | null) {
  if (!repo) throw new SyncError("This forum has no GitHub repo yet. Set one with `/setup forum add`.");
  return repo;
}

async function handleIssueCommand(interaction: ChatInputCommandInteraction) {
  const { thread, kind, repo } = requireForumThread(interaction);
  const subcommand = interaction.options.getSubcommand();

  if (subcommand === "status") return showStatus(interaction, thread.id);

  requireStaff(interaction);

  switch (subcommand) {
    case "create": {
      assertUnlinked(thread.id);
      await interaction.deferReply();
      const type = (interaction.options.getString("type") as IssueKind | null) ?? kind;
      const title = interaction.options.getString("title") ?? undefined;
      const link = await createIssueForThread(thread, type, requireRepo(repo), interaction.user, title);
      await interaction.editReply({ embeds: [linkEmbed(link, "GitHub issue created")] });
      return;
    }
    case "link": {
      assertUnlinked(thread.id);
      const target = requireRepo(repo);
      await interaction.deferReply();
      const number = interaction.options.getInteger("number", true);
      const link = await linkExistingIssue(thread, kind, target, number, interaction.user);
      await interaction.editReply({ embeds: [linkEmbed(link, "Linked to GitHub issue")] });
      return;
    }
    case "unlink": {
      const link = await unlinkThread(thread);
      await interaction.reply({
        content: `Unlinked from ${link.repo}#${link.issueNumber}. The GitHub issue was left unchanged.`,
      });
      return;
    }
  }
}

async function showStatus(interaction: ChatInputCommandInteraction, threadId: string) {
  const link = links.byThread(threadId);
  if (!link) throw new SyncError("This post isn't linked to a GitHub issue.");

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  const issue = await getIssue(link.repo, link.issueNumber);
  if (!issue) throw new SyncError(`Issue #${link.issueNumber} no longer exists. Use \`/issue unlink\` to clear it.`);

  const open = issue.state === "open";
  const labels = issue.labels.map((l) => (typeof l === "string" ? l : l.name)).filter(Boolean);
  const assignees = issue.assignees?.map((a) => a.login) ?? [];

  await interaction.editReply({
    embeds: [
      new EmbedBuilder()
        .setColor(open ? Colors.success : Colors.merged)
        .setTitle(`${link.repo}#${issue.number}: ${issue.title}`.slice(0, 256))
        .setURL(issue.html_url)
        .addFields(
          { name: "State", value: open ? "Open" : `Closed (${issue.state_reason ?? "completed"})`, inline: true },
          { name: "Type", value: KIND_LABEL[link.kind], inline: true },
          { name: "Comments", value: String(issue.comments), inline: true },
          { name: "Labels", value: labels.join(", ") || "None", inline: true },
          { name: "Assignees", value: assignees.join(", ") || "None", inline: true },
        ),
    ],
  });
}

async function handleCreateButton(interaction: ButtonInteraction) {
  const { thread, kind, repo } = requireForumThread(interaction);
  requireStaff(interaction);
  assertUnlinked(thread.id);
  const target = requireRepo(repo);

  await interaction.deferReply();
  const link = await createIssueForThread(thread, kind, target, interaction.user);
  await interaction.editReply({ embeds: [linkEmbed(link, "GitHub issue created")] });

  // Drop the "Track on GitHub" button from the welcome message now that it's done.
  await interaction.message
    .edit({ components: withoutComponent(interaction.message, ComponentIds.createIssue) })
    .catch(() => {});
}

async function handleTopicSelect(interaction: StringSelectMenuInteraction) {
  const { thread } = requireForumThread(interaction);
  if (!canManagePost(interaction, thread)) {
    throw new SyncError("Only the person who opened this post or staff can choose its tags.");
  }

  const applied = await setTopicTags(thread, interaction.values);
  const [welcome] = interaction.message.embeds;

  // Swap the prompt for the chosen tags and drop the menu; tags can still be edited from the post itself.
  const embed = welcome ? EmbedBuilder.from(welcome) : new EmbedBuilder().setColor(Colors.brand);
  embed.setFields(
    ...(welcome?.fields ?? []).filter((field) => field.name !== WelcomeFields.topicPrompt),
    {
      name: WelcomeFields.taggedAs,
      value: applied.map((tag) => `${tag.emoji?.name ?? ""} **${tag.name}**`.trim()).join(", ") || "No tags",
    },
  );

  await interaction.update({
    embeds: [embed],
    components: withoutComponent(interaction.message, ComponentIds.topics),
  });
}

/** `/resolve` and the "Mark resolved" button. */
async function handleResolve(interaction: ChatInputCommandInteraction | ButtonInteraction) {
  const { thread } = requireForumThread(interaction);
  const staff = isStaff(interaction);
  if (!staff && interaction.user.id !== thread.ownerId) {
    throw new SyncError("Only the person who opened this post or staff can resolve it.");
  }

  // Staff pressing the button pick a reason first; the author can only mark their post Resolved.
  if (interaction.isButton() && staff) {
    await interaction.reply({
      content: "Why is this post being closed?",
      components: [resolveReasonPicker()],
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const options = interaction.isChatInputCommand() ? interaction.options : null;
  const reason = (options?.getString("reason") as ResolveReason | null) ?? "resolved";
  if (reason !== "resolved" && !staff) throw new SyncError("Only staff can close a post as Added, Rejected, or Stale.");
  const closeIssue = staff && (options?.getBoolean("close_issue") ?? true);

  await interaction.deferReply();
  await resolvePost(thread, interaction.user, reason, closeIssue, (message) => interaction.editReply(message));
}

/** A reason button from the staff picker. */
async function handleResolveAs(interaction: ButtonInteraction) {
  const { thread } = requireForumThread(interaction);
  requireStaff(interaction);
  const reason = interaction.customId.slice(ComponentIds.resolveAs.length);
  if (!(reason in RESOLVE_REASONS)) return;

  await interaction.deferUpdate();
  await resolvePost(thread, interaction.user, reason as ResolveReason, true, (message) => thread.send(message));
  await interaction.editReply({
    content: `Closed as **${RESOLVE_REASONS[reason as ResolveReason].label}**.`,
    components: [],
  });
}

/** Closes the linked issue if asked, announces the outcome, then tags and closes the post. */
async function resolvePost(
  thread: AnyThreadChannel,
  actor: User,
  reason: ResolveReason,
  closeIssue: boolean,
  announce: (message: ReturnType<typeof closingNotice>) => Promise<unknown>,
) {
  const info = RESOLVE_REASONS[reason];
  const { link, closedIssue, status } = await resolveThread(thread, actor, {
    closeIssue: closeIssue && info.closeAs !== null,
    reason: info.closeAs ?? "completed",
    label: info.label,
  });

  const lines = [`Closed as **${info.label}** by ${actor}.`];
  if (closedIssue && link) lines.push(`Closed [${link.repo}#${link.issueNumber}](${link.issueUrl}).`);
  const embed = new EmbedBuilder().setColor(info.color).setTitle(`${info.emoji} ${info.label}`);
  await announce(closingNotice(thread, embed, lines));

  posts.markClosed(thread.id, reason);
  await updateThread(thread, {
    // Added/Rejected replace the status tag. Resolved/Stale keep a still-open issue's Pending tag.
    status: info.status ?? (link && !closedIssue ? status : null),
    addTags: info.tag ? [info.tag] : [],
    removeTags: CLOSE_TAG_NAMES.filter((name) => name !== info.tag),
    archived: true,
    locked: true,
    reason: `Closed as ${info.label} by ${actor.username}`,
  });
}
