import {
  EmbedBuilder,
  MessageFlags,
  type ButtonInteraction,
  type AnyThreadChannel,
  type ChatInputCommandInteraction,
  type Interaction,
  type StringSelectMenuInteraction,
  type User,
} from "discord.js";
import { config, type IssueKind } from "../config.js";
import { links, posts } from "../db.js";
import { getIssue } from "../github.js";
import { createIssueForThread, linkExistingIssue, resolveThread, SyncError, unlinkThread } from "../sync.js";
import { reactivatePost } from "../tracking.js";
import { handleAnnounceCommand, handleAnnounceComponent, handleAnnounceModal } from "./announce.js";
import { handleAddDetailsButton, handleDetailsModal } from "./details.js";
import { handleFaqAnswerButton, handleFaqAnswerPick, handleFaqAutocomplete, handleFaqMergeButton } from "./faq.js";
import { handleFaqCommand, handleFaqPanelComponent, handleFaqPanelModal } from "./faq-panel.js";
import { handleLockClosedCommand } from "./lock-closed.js";
import {
  announceReactivated,
  handleReactivateAutocomplete,
  handleReactivateCommand,
  isClosedPost,
} from "./reactivate.js";
import { handleDetailQuestionsModal, handleSetupCommand } from "./setup.js";
import { handleStatsCommand } from "./stats.js";
import {
  asForumThread,
  CLOSE_TAG_NAMES,
  ComponentIds,
  Colors,
  isStaff,
  KIND_LABEL,
  linkEmbed,
  reactivateButton,
  reopenNoticeLines,
  RESOLVE_REASONS,
  resolveReasonPicker,
  setTopicTags,
  updateThread,
  WelcomeFields,
  withoutComponent,
  type ResolveReason,
} from "./util.js";

type ThreadInteraction = ChatInputCommandInteraction | ButtonInteraction | StringSelectMenuInteraction;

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
      }
    } else if (interaction.isChatInputCommand()) {
      if (interaction.commandName === "setup" && interaction.inCachedGuild()) await handleSetupCommand(interaction);
      else if (interaction.commandName === "announce" && interaction.inCachedGuild()) await handleAnnounceCommand(interaction);
      else if (interaction.commandName === "issue") await handleIssueCommand(interaction);
      else if (interaction.commandName === "resolve") await handleResolve(interaction);
      else if (interaction.commandName === "reactivate" && interaction.inCachedGuild()) {
        await handleReactivateCommand(interaction);
      } else if (interaction.commandName === "lock-closed" && interaction.inCachedGuild()) {
        requireStaff(interaction, "Only staff can lock closed posts.");
        await handleLockClosedCommand(interaction);
      } else if (interaction.commandName === "stats" && interaction.inCachedGuild()) {
        requireStaff(interaction, "Only staff can see support stats.");
        await handleStatsCommand(interaction);
      } else if (interaction.commandName === "faq" && interaction.inCachedGuild()) {
        requireStaff(interaction, "Only staff can use the FAQ.");
        await handleFaqCommand(interaction);
      }
    } else if (interaction.customId.startsWith(ComponentIds.announce)) {
      if (interaction.inCachedGuild()) await handleAnnounceComponent(interaction);
    } else if (interaction.customId === ComponentIds.faqAnswer) {
      if (interaction.isButton() && interaction.inCachedGuild()) await handleFaqAnswerButton(interaction);
    } else if (interaction.customId === ComponentIds.faqAnswerPick) {
      if (interaction.isStringSelectMenu() && interaction.inCachedGuild()) await handleFaqAnswerPick(interaction);
    } else if (interaction.customId.startsWith(ComponentIds.faqMerge)) {
      if (interaction.isButton() && interaction.inCachedGuild()) await handleFaqMergeButton(interaction);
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
      await handleReactivate(interaction);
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

function requireStaff(interaction: ThreadInteraction, message = "Only staff can manage GitHub issues.") {
  if (!isStaff(interaction)) throw new SyncError(message);
}

function requireRepo(repo: string | null) {
  if (!repo) throw new SyncError("This forum has no GitHub repo yet. Set one with `/setup forum add`.");
  return repo;
}

function requireUnlinked(threadId: string) {
  const link = links.byThread(threadId);
  if (link) throw new SyncError(`Already tracked as [${link.repo}#${link.issueNumber}](${link.issueUrl}).`);
}

async function handleIssueCommand(interaction: ChatInputCommandInteraction) {
  const { thread, kind, repo } = requireForumThread(interaction);
  const subcommand = interaction.options.getSubcommand();

  if (subcommand === "status") return showStatus(interaction, thread.id);

  requireStaff(interaction);

  switch (subcommand) {
    case "create": {
      requireUnlinked(thread.id);
      await interaction.deferReply();
      const type = (interaction.options.getString("type") as IssueKind | null) ?? kind;
      const title = interaction.options.getString("title") ?? undefined;
      const link = await createIssueForThread(thread, type, requireRepo(repo), interaction.user, title);
      await interaction.editReply({ embeds: [linkEmbed(link, "GitHub issue created")] });
      return;
    }
    case "link": {
      requireUnlinked(thread.id);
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
  requireUnlinked(thread.id);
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
  if (!isStaff(interaction) && interaction.user.id !== thread.ownerId) {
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

/**
 * The "Reactivate" button on a closed post. Closed posts are locked, and Discord only lets members with
 * Manage Threads press buttons in a locked post, so in practice this is for staff; authors use `/reactivate`.
 */
async function handleReactivate(interaction: ButtonInteraction) {
  const { thread } = requireForumThread(interaction);
  if (!isStaff(interaction) && interaction.user.id !== thread.ownerId) {
    throw new SyncError("Only the person who opened this post or staff can reactivate it.");
  }

  const components = withoutComponent(interaction.message, ComponentIds.reactivate);
  await interaction.deferUpdate();

  // Already reopened, e.g. by staff.
  if (!isClosedPost(thread)) {
    await interaction.followUp({ content: "This post isn't closed anymore.", flags: MessageFlags.Ephemeral });
    // Messages in a closed post can't be edited, so the button only goes away if the post is open.
    if (!thread.archived) await interaction.editReply({ components }).catch(() => {});
    return;
  }

  await reactivatePost(thread, interaction.user);
  await interaction.editReply({ components });
  await announceReactivated(thread, interaction.user);
}

/** Closes the linked issue if asked, announces the outcome, then tags and closes the post. */
async function resolvePost(
  thread: AnyThreadChannel,
  actor: User,
  reason: ResolveReason,
  closeIssue: boolean,
  announce: (message: { embeds: EmbedBuilder[]; components: ReturnType<typeof reactivateButton>[] }) => Promise<unknown>,
) {
  const info = RESOLVE_REASONS[reason];
  const { link, closedIssue, status } = await resolveThread(thread, actor, {
    closeIssue: closeIssue && info.closeAs !== null,
    reason: info.closeAs ?? "completed",
    label: info.label,
  });

  const lines = [`Closed as **${info.label}** by ${actor}.`];
  if (closedIssue && link) lines.push(`Closed [${link.repo}#${link.issueNumber}](${link.issueUrl}).`);
  lines.push("", ...reopenNoticeLines(thread));
  await announce({
    embeds: [
      new EmbedBuilder()
        .setColor(info.color)
        .setTitle(`${info.emoji} ${info.label}`)
        .setDescription(lines.join("\n")),
    ],
    components: [reactivateButton()],
  });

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
