import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  CheckboxBuilder,
  ContainerBuilder,
  FileUploadBuilder,
  LabelBuilder,
  MediaGalleryBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  SectionBuilder,
  SeparatorBuilder,
  SeparatorSpacingSize,
  StringSelectMenuBuilder,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  ThumbnailBuilder,
  type Attachment,
  type AttachmentPayload,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type GuildMember,
  type Message,
  type ModalSubmitInteraction,
  type NewsChannel,
  type Role,
  type StringSelectMenuInteraction,
  type TextChannel,
} from "discord.js";
import { announcements } from "../db.js";
import { SyncError } from "../sync.js";
import { Colors, ComponentIds, isStaff, truncate } from "./util.js";

const COLOR_CHOICES = [
  { label: "Blurple", value: Colors.brand, emoji: "🟦" },
  { label: "Green", value: Colors.success, emoji: "🟩" },
  { label: "Purple", value: Colors.merged, emoji: "🟪" },
  { label: "Yellow", value: Colors.warning, emoji: "🟨" },
  { label: "Red", value: Colors.danger, emoji: "🟥" },
  { label: "Gray", value: Colors.muted, emoji: "⬜" },
];

/** What each builder button, menu and form does; part of their custom IDs. */
const Actions = {
  header: "header",
  footer: "footer",
  /** Forms for one block; followed by `:<index>` or `:new`. */
  text: "text",
  media: "media",
  divider: "divider",
  /** Select menu that opens the form for one block. */
  pickBlock: "pick-block",
  color: "color",
  customColor: "custom-color",
  post: "post",
  cancel: "cancel",
} as const;

/** Keeps the builder message under Discord's 40-component limit, and the block menus under 25 options. */
const MAX_BLOCKS = 15;
/** Discord allows 4000 characters of text per message; the builder's own header text needs some of that. */
const MAX_TEXT_LENGTH = 3500;
const MAX_MEDIA_PER_BLOCK = 10;
/** Drafts are dropped after this long without changes. */
const DRAFT_TTL_MS = 60 * 60 * 1000;

type AnnounceChannel = TextChannel | NewsChannel;

/** A piece of the announcement's body. Blocks appear in order, between the title and the footer. */
type Block =
  | { type: "text"; text: string }
  /** Images and videos, shown as a gallery. */
  | { type: "media"; urls: string[] }
  | { type: "divider"; line: boolean };

/** Everything the builder edits. Stored as JSON with each announcement so `/announce edit` can reopen it. */
interface AnnouncementContent {
  color?: number;
  /** Small line above the title (markdown). */
  author?: string;
  title?: string;
  url?: string;
  thumbnail?: string;
  blocks: Block[];
  footer?: string;
  timestamp: boolean;
  /** Mention shown above the announcement, e.g. "@everyone". */
  ping?: string;
}

interface Draft {
  id: string;
  ownerId: string;
  target:
    | { mode: "post"; channel: AnnounceChannel; ping: Role | null; publish: boolean }
    | { mode: "edit"; message: Message<true> };
  content: AnnouncementContent;
  /** Files uploaded through the builder, keyed by `urlKey`. They're re-uploaded with the message. */
  uploads: Map<string, Attachment>;
  expiry: NodeJS.Timeout;
}

const drafts = new Map<string, Draft>();

function saveDraft(draft: Omit<Draft, "expiry">) {
  const expiry = setTimeout(() => drafts.delete(draft.id), DRAFT_TTL_MS).unref();
  drafts.set(draft.id, { ...draft, expiry });
}

/** `/announce post` and `/announce edit`: open a builder (only visible to the staff member) with a live preview. */
export async function handleAnnounceCommand(interaction: ChatInputCommandInteraction<"cached">) {
  if (!isStaff(interaction)) throw new SyncError("Only staff can post announcements.");

  if (interaction.options.getSubcommand() === "edit") {
    const { message, stored } = await findAnnouncement(interaction);
    checkPermissions(interaction.member, message.channel as AnnounceChannel, { files: false, ping: null });
    const content = stored ? withAttachmentUrls(JSON.parse(stored) as AnnouncementContent, message) : fromEmbed(message);
    if (textLength(content) > MAX_TEXT_LENGTH) {
      throw new SyncError("That announcement has too much text for the builder. Shorten it in a new `/announce post`.");
    }
    saveDraft({ id: interaction.id, ownerId: interaction.user.id, target: { mode: "edit", message }, content, uploads: new Map() });
  } else {
    const channel =
      interaction.options.getChannel("channel", false, [ChannelType.GuildText, ChannelType.GuildAnnouncement]) ??
      interaction.channel;
    if (channel?.type !== ChannelType.GuildText && channel?.type !== ChannelType.GuildAnnouncement) {
      throw new SyncError("Pick a text or announcement channel with the `channel` option.");
    }
    const ping = interaction.options.getRole("ping");
    const publish = interaction.options.getBoolean("publish") ?? false;
    if (publish && channel.type !== ChannelType.GuildAnnouncement) {
      throw new SyncError("`publish` only works in announcement channels.");
    }
    checkPermissions(interaction.member, channel, { files: false, ping });
    saveDraft({
      id: interaction.id,
      ownerId: interaction.user.id,
      target: { mode: "post", channel, ping, publish },
      content: {
        color: Colors.brand,
        author: interaction.guild.name,
        blocks: [],
        timestamp: true,
        ping: ping ? pingText(ping) : undefined,
      },
      uploads: new Map(),
    });
  }

  await interaction.reply({
    ...renderBuilder(drafts.get(interaction.id)!),
    flags: MessageFlags.Ephemeral | MessageFlags.IsComponentsV2,
  });
}

async function findAnnouncement(interaction: ChatInputCommandInteraction<"cached">) {
  // Accepts a message link or a bare message ID; either way the ID is the last number in it.
  const messageId = interaction.options.getString("message", true).match(/(\d{17,20})\D*$/)?.[1];
  const record = messageId ? announcements.get(messageId) : undefined;
  if (!record || record.guildId !== interaction.guildId) {
    throw new SyncError("That isn't an announcement posted with `/announce` in this server. Paste its message link.");
  }

  const channel = interaction.guild.channels.cache.get(record.channelId);
  if (channel?.type !== ChannelType.GuildText && channel?.type !== ChannelType.GuildAnnouncement) {
    announcements.remove(record.messageId);
    throw new SyncError("The channel that announcement was in no longer exists.");
  }
  const message = await channel.messages.fetch(record.messageId).catch(() => null);
  if (!message || (!record.content && !message.embeds[0])) {
    announcements.remove(record.messageId);
    throw new SyncError("That announcement was deleted.");
  }
  return { message, stored: record.content };
}

/** Stored content points at the message's files as `attachment://name`; the builder needs their real links. */
function withAttachmentUrls(content: AnnouncementContent, message: Message<true>): AnnouncementContent {
  const resolve = (url: string) => {
    if (!url.startsWith("attachment://")) return url;
    const name = url.slice("attachment://".length);
    return message.attachments.find((attachment) => attachment.name === name)?.url;
  };
  return {
    ...content,
    thumbnail: content.thumbnail && resolve(content.thumbnail),
    blocks: content.blocks
      .map((block) =>
        block.type === "media" ? { ...block, urls: block.urls.map(resolve).filter((url) => url !== undefined) } : block,
      )
      .filter((block) => block.type !== "media" || block.urls.length > 0),
  };
}

/** Announcements posted before the builder used blocks were embeds; this turns one into blocks. */
function fromEmbed(message: Message<true>): AnnouncementContent {
  const embed = message.embeds[0]!;
  const blocks: Block[] = [];
  if (embed.description) blocks.push({ type: "text", text: embed.description });
  const fields = embed.fields.map((field) => `**${field.name}**\n${field.value}`).join("\n\n");
  if (fields) blocks.push({ type: "text", text: fields });
  if (embed.image) blocks.push({ type: "media", urls: [embed.image.url] });

  const author = embed.author && (embed.author.url ? `[${embed.author.name}](${embed.author.url})` : embed.author.name);
  let thumbnail = embed.thumbnail?.url;
  // A thumbnail sits next to the title, so without one it becomes the first image instead.
  if (thumbnail && !embed.title && !author) {
    blocks.unshift({ type: "media", urls: [thumbnail] });
    thumbnail = undefined;
  }
  return {
    color: embed.color ?? undefined,
    author: author || undefined,
    title: embed.title ?? undefined,
    url: embed.url ?? undefined,
    thumbnail,
    blocks,
    footer: embed.footer?.text,
    timestamp: Boolean(embed.timestamp),
    ping: message.content || undefined,
  };
}

/** Makes sure both the bot and the staff member are allowed to do everything the announcement needs. */
function checkPermissions(
  member: GuildMember,
  channel: AnnounceChannel,
  { files, ping }: { files: boolean; ping: Role | null },
) {
  const own = channel.permissionsFor(member);
  if (!own.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
    throw new SyncError(`You can't send messages in ${channel}.`);
  }
  // Same rule Discord applies to people: unmentionable roles and @everyone need Mention Everyone.
  if (ping && (ping.id === channel.guildId || !ping.mentionable) && !own.has(PermissionFlagsBits.MentionEveryone)) {
    throw new SyncError(`You don't have permission to ping ${pingText(ping)} in ${channel}.`);
  }

  const bot = channel.guild.members.me && channel.permissionsFor(channel.guild.members.me);
  const needed = {
    "View Channel": PermissionFlagsBits.ViewChannel,
    "Send Messages": PermissionFlagsBits.SendMessages,
    ...(files ? { "Attach Files": PermissionFlagsBits.AttachFiles } : {}),
    ...(ping && !ping.mentionable ? { "Mention Everyone": PermissionFlagsBits.MentionEveryone } : {}),
  };
  const missing = Object.entries(needed).filter(([, flag]) => !bot?.has(flag));
  if (missing.length) {
    throw new SyncError(`I'm missing these permissions in ${channel}: ${missing.map(([name]) => name).join(", ")}.`);
  }
}

function customId(draft: Draft, action: string, extra?: string) {
  return [`${ComponentIds.announce}${action}`, draft.id, extra].filter(Boolean).join(":");
}

function hasContent(content: AnnouncementContent) {
  return Boolean(content.title || content.blocks.some((block) => block.type !== "divider"));
}

function textDisplay(content: string) {
  return new TextDisplayBuilder().setContent(content);
}

function headingText(content: AnnouncementContent) {
  const title = content.title && (content.url ? `[${content.title}](${content.url})` : content.title);
  return [content.author && `-# ${content.author}`, title && `## ${title}`].filter(Boolean).join("\n");
}

function footerText(content: AnnouncementContent, postedAt: number) {
  const parts = [content.footer, content.timestamp && `<t:${Math.floor(postedAt / 1000)}:f>`].filter(Boolean);
  return parts.length ? `-# ${parts.join(" • ")}` : "";
}

/** All the text Discord counts toward its per-message limit. */
function textLength(content: AnnouncementContent) {
  const parts = [
    content.ping,
    headingText(content),
    footerText(content, Date.now()),
    ...content.blocks.map((block) => (block.type === "text" ? block.text : "")),
  ];
  return parts.reduce((total, part) => total + (part?.length ?? 0), 0);
}

/** The announcement itself: a colored box with the title, the blocks in order, then the footer. */
function renderAnnouncement(content: AnnouncementContent, postedAt: number) {
  const container = new ContainerBuilder();
  if (content.color !== undefined) container.setAccentColor(content.color);

  const heading = headingText(content);
  if (heading && content.thumbnail) {
    container.addSectionComponents(
      new SectionBuilder()
        .addTextDisplayComponents(textDisplay(heading))
        .setThumbnailAccessory(new ThumbnailBuilder().setURL(content.thumbnail)),
    );
  } else if (heading) {
    container.addTextDisplayComponents(textDisplay(heading));
  }

  for (const block of content.blocks) {
    if (block.type === "text") container.addTextDisplayComponents(textDisplay(block.text));
    else if (block.type === "media") {
      container.addMediaGalleryComponents(new MediaGalleryBuilder().addItems(block.urls.map((url) => ({ media: { url } }))));
    } else {
      container.addSeparatorComponents(new SeparatorBuilder().setDivider(block.line).setSpacing(SeparatorSpacingSize.Large));
    }
  }

  const footer = footerText(content, postedAt);
  if (footer) container.addTextDisplayComponents(textDisplay(footer));
  return container;
}

const BLOCK_EMOJI = { text: "📝", media: "🖼️", divider: "➖" } as const;

function blockSummary(block: Block) {
  switch (block.type) {
    case "text": {
      const line = block.text.split("\n").find((l) => l.trim()) ?? "";
      return line.replace(/^[\s#>*_~`-]+/, "") || "Text";
    }
    case "media":
      return block.urls.length === 1 ? "1 image or video" : `${block.urls.length} images or videos`;
    case "divider":
      return block.line ? "Divider line" : "Blank space";
  }
}

/** The builder message: a preview of the announcement and the controls for changing it. */
function renderBuilder(draft: Draft) {
  const { target, content } = draft;
  const header =
    target.mode === "post"
      ? [
          `**Announcement draft** for ${target.channel}`,
          target.ping && `pings ${pingText(target.ping)}`,
          target.publish && "publishes to following servers",
        ]
          .filter(Boolean)
          .join(" · ")
      : `**Editing** ${target.message.url}`;

  const intro = textDisplay(
    `${header}\n-# Only you can see this. **Title** and **Footer** set the top and bottom; text, images, videos and ` +
      "dividers go in between, in any order. Pick a block in the menu to change, move or remove it.",
  );

  const preview = hasContent(content)
    ? renderAnnouncement(content, timestampFor(draft))
    : new ContainerBuilder()
        .setAccentColor(Colors.muted)
        .addTextDisplayComponents(textDisplay("*Nothing here yet. Press **Title** or **Add text** to start writing.*"));

  const full = content.blocks.length >= MAX_BLOCKS;
  const button = (action: string, text: string, emoji: string, style = ButtonStyle.Secondary) =>
    new ButtonBuilder().setCustomId(customId(draft, action, "new")).setLabel(text).setEmoji(emoji).setStyle(style);
  const edit = new ActionRowBuilder<ButtonBuilder>().addComponents(
    button(Actions.header, "Title", "✏️", ButtonStyle.Primary),
    button(Actions.text, "Add text", BLOCK_EMOJI.text).setDisabled(full),
    button(Actions.media, "Add images/videos", BLOCK_EMOJI.media).setDisabled(full),
    button(Actions.divider, "Add divider", BLOCK_EMOJI.divider).setDisabled(full),
    button(Actions.footer, "Footer", "🔻"),
  );

  const color = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
    new StringSelectMenuBuilder()
      .setCustomId(customId(draft, Actions.color))
      .setPlaceholder("Color")
      .addOptions(
        ...COLOR_CHOICES.map((choice) => ({
          label: choice.label,
          value: String(choice.value),
          emoji: choice.emoji,
          default: choice.value === content.color,
        })),
        { label: "Custom color…", value: Actions.customColor, emoji: "🎨", description: hexColor(content.color) },
      ),
  );

  const blocks = content.blocks.length
    ? [
        new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId(customId(draft, Actions.pickBlock))
            .setPlaceholder("Change, move or remove a block…")
            .addOptions(
              content.blocks.map((block, index) => ({
                label: truncate(`${index + 1}. ${blockSummary(block)}`, 100),
                value: String(index),
                emoji: BLOCK_EMOJI[block.type],
              })),
            ),
        ),
      ]
    : [];

  const finish = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(customId(draft, Actions.post))
      .setLabel(target.mode === "post" ? "Post" : "Save changes")
      .setEmoji(target.mode === "post" ? "📣" : "💾")
      .setStyle(ButtonStyle.Success)
      .setDisabled(!hasContent(content)),
    new ButtonBuilder().setCustomId(customId(draft, Actions.cancel)).setLabel("Discard").setStyle(ButtonStyle.Danger),
  );

  return {
    components: [intro, preview, edit, color, ...blocks, finish],
    flags: MessageFlags.IsComponentsV2 as const,
    allowedMentions: { parse: [] },
  };
}

function timestampFor(draft: Draft) {
  // An edited announcement keeps the time it was first posted.
  return draft.target.mode === "edit" ? draft.target.message.createdTimestamp : Date.now();
}

function hexColor(color: number | undefined) {
  return `#${(color ?? 0).toString(16).padStart(6, "0")}`;
}

function parseCustomId(interaction: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction) {
  const [action, draftId, extra] = interaction.customId.slice(ComponentIds.announce.length).split(":");
  return { action, draftId, extra };
}

function getDraft(interaction: ButtonInteraction | StringSelectMenuInteraction | ModalSubmitInteraction) {
  const draft = drafts.get(parseCustomId(interaction).draftId ?? "");
  if (!draft) throw new SyncError("This draft expired (or the bot restarted). Run `/announce` again.");
  if (draft.ownerId !== interaction.user.id) throw new SyncError("This isn't your draft.");
  draft.expiry.refresh();
  return draft;
}

/** Buttons and menus on the builder message. */
export async function handleAnnounceComponent(
  interaction: ButtonInteraction<"cached"> | StringSelectMenuInteraction<"cached">,
) {
  const draft = getDraft(interaction);
  const { action } = parseCustomId(interaction);
  const { content } = draft;

  switch (action) {
    case Actions.header:
      return interaction.showModal(headerModal(draft));
    case Actions.footer:
      return interaction.showModal(footerModal(draft));
    case Actions.text:
    case Actions.media:
    case Actions.divider:
      if (content.blocks.length >= MAX_BLOCKS) throw new SyncError(`An announcement can have at most ${MAX_BLOCKS} blocks.`);
      return interaction.showModal(blockModal(draft, action, null));
    case Actions.pickBlock: {
      if (!interaction.isStringSelectMenu()) return;
      const index = Number(interaction.values[0]);
      const block = content.blocks[index];
      if (!block) throw new SyncError("That block no longer exists.");
      return interaction.showModal(blockModal(draft, block.type, index));
    }
    case Actions.color: {
      if (!interaction.isStringSelectMenu()) return;
      const [value] = interaction.values;
      if (value === Actions.customColor) return interaction.showModal(customColorModal(draft));
      content.color = Number(value);
      return interaction.update(renderBuilder(draft));
    }
    case Actions.post:
      if (interaction.isButton()) return postDraft(interaction, draft);
      return;
    case Actions.cancel:
      clearTimeout(draft.expiry);
      drafts.delete(draft.id);
      return interaction.update({ components: [textDisplay("Discarded the draft.")] });
  }
}

function textInput(customId: string, style: TextInputStyle, maxLength: number, value?: string | null) {
  const input = new TextInputBuilder().setCustomId(customId).setStyle(style).setMaxLength(maxLength).setRequired(false);
  if (value) input.setValue(value.slice(0, maxLength));
  return input;
}

function label(text: string, description?: string) {
  const builder = new LabelBuilder().setLabel(text);
  return description ? builder.setDescription(description) : builder;
}

function upload(id: string, maxFiles: number) {
  return new FileUploadBuilder().setCustomId(id).setRequired(false).setMaxValues(maxFiles);
}

function headerModal(draft: Draft) {
  const { content } = draft;
  return new ModalBuilder()
    .setCustomId(customId(draft, Actions.header))
    .setTitle("Title")
    .addLabelComponents(
      label("Author", "Small line above the title. Markdown links work: [name](https://…).").setTextInputComponent(
        textInput("author", TextInputStyle.Short, 256, content.author),
      ),
      label("Title", "Bold heading at the top of the announcement.").setTextInputComponent(
        textInput("title", TextInputStyle.Short, 256, content.title),
      ),
      label("Title link", "Optional. Makes the title a link.").setTextInputComponent(
        textInput("url", TextInputStyle.Short, 512, content.url).setPlaceholder("https://"),
      ),
      label("Thumbnail", "Small image next to the title. Upload one, or use the link below.").setFileUploadComponent(
        upload("thumbnail-file", 1),
      ),
      label("Thumbnail link", "Clear it to remove the thumbnail.").setTextInputComponent(
        textInput("thumbnail-url", TextInputStyle.Short, 2000, content.thumbnail).setPlaceholder("https://"),
      ),
    );
}

function footerModal(draft: Draft) {
  const { content } = draft;
  return new ModalBuilder()
    .setCustomId(customId(draft, Actions.footer))
    .setTitle("Footer")
    .addLabelComponents(
      label("Footer text", "Small text on the last line. Clear it to remove it.").setTextInputComponent(
        textInput("text", TextInputStyle.Short, 2048, content.footer),
      ),
      label("Show posting time", "Shown on the footer line, in each reader's own time zone.").setCheckboxComponent(
        new CheckboxBuilder().setCustomId("timestamp").setDefault(content.timestamp),
      ),
    );
}

/** Where a block goes: "0" is the top, "n" is after the n-th of the other blocks. */
function positionSelect(draft: Draft, index: number | null) {
  const others = draft.content.blocks.map((block, i) => ({ block, number: i + 1 })).filter((_, i) => i !== index);
  const current = index ?? others.length;
  return new StringSelectMenuBuilder()
    .setCustomId("position")
    .addOptions(
      { label: "At the top, under the title", value: "0", default: current === 0 },
      ...others.map(({ block, number }, i) => ({
        label: truncate(`After ${number}. ${blockSummary(block)}`, 100),
        value: String(i + 1),
        emoji: BLOCK_EMOJI[block.type],
        default: current === i + 1,
      })),
    );
}

const BLOCK_TITLES = { text: "text", media: "images & videos", divider: "divider" } as const;

/** Form for adding (`index` null) or changing one block, including where it goes. */
function blockModal(draft: Draft, type: Block["type"], index: number | null) {
  const block = index === null ? undefined : draft.content.blocks[index];
  const modal = new ModalBuilder()
    .setCustomId(customId(draft, Actions[type], index === null ? "new" : String(index)))
    .setTitle(`${block ? "Change" : "Add"} ${BLOCK_TITLES[type]}`);

  if (type === "text") {
    modal.addLabelComponents(
      label("Text", "Supports markdown: **bold**, # headings, lists, [links](https://…).").setTextInputComponent(
        textInput("text", TextInputStyle.Paragraph, 4000, block?.type === "text" ? block.text : null).setRequired(true),
      ),
    );
  } else if (type === "media") {
    modal.addLabelComponents(
      label("Upload", `Up to ${MAX_MEDIA_PER_BLOCK} images or videos. They're added after the links below.`).setFileUploadComponent(
        upload("files", MAX_MEDIA_PER_BLOCK),
      ),
      label("Links", "Images or videos, one link per line. Delete a line to remove it.").setTextInputComponent(
        textInput("links", TextInputStyle.Paragraph, 4000, block?.type === "media" ? block.urls.join("\n") : null),
      ),
    );
  } else {
    modal.addLabelComponents(
      label("Show a line", "Untick for blank space instead.").setCheckboxComponent(
        new CheckboxBuilder().setCustomId("line").setDefault(block?.type === "divider" ? block.line : true),
      ),
    );
  }

  modal.addLabelComponents(label("Position").setStringSelectMenuComponent(positionSelect(draft, index)));
  if (block) {
    modal.addLabelComponents(
      label("Remove this block").setCheckboxComponent(new CheckboxBuilder().setCustomId("remove").setDefault(false)),
    );
  }
  return modal;
}

function customColorModal(draft: Draft) {
  return new ModalBuilder()
    .setCustomId(customId(draft, Actions.customColor))
    .setTitle("Custom color")
    .addLabelComponents(
      label("Hex color", "For example #ff7a00.").setTextInputComponent(
        textInput("hex", TextInputStyle.Short, 7, hexColor(draft.content.color)).setMinLength(6).setRequired(true),
      ),
    );
}

/** A submitted builder form. Applies the change and refreshes the preview. */
export async function handleAnnounceModal(interaction: ModalSubmitInteraction<"cached">) {
  const draft = getDraft(interaction);
  const { action, extra } = parseCustomId(interaction);
  const value = (id: string) => interaction.fields.getTextInputValue(id).trim();

  // Work on a copy so a rejected change leaves the draft as it was.
  const content = structuredClone(draft.content);
  const newUploads: Attachment[] = [];
  const uploaded = (id: string, kind: "image" | "media") => {
    const files = [...(interaction.fields.getUploadedFiles(id)?.values() ?? [])];
    for (const file of files) checkUpload(file, kind, interaction.attachmentSizeLimit);
    newUploads.push(...files);
    return files.map((file) => file.url);
  };

  switch (action) {
    case Actions.header: {
      content.author = value("author") || undefined;
      content.title = value("title") || undefined;
      content.url = optionalUrl(value("url"), "Title link");
      if (content.url && !content.title) throw new SyncError("A title link needs a title.");
      content.thumbnail = uploaded("thumbnail-file", "image")[0] ?? optionalUrl(value("thumbnail-url"), "Thumbnail link");
      if (content.thumbnail && !content.title && !content.author) {
        throw new SyncError("The thumbnail sits next to the title, so add a title or author too.");
      }
      break;
    }
    case Actions.footer:
      content.footer = value("text") || undefined;
      content.timestamp = interaction.fields.getCheckbox("timestamp");
      break;
    case Actions.text:
    case Actions.media:
    case Actions.divider: {
      const { blocks } = content;
      const index = extra === "new" ? null : Number(extra);
      if (index === null && blocks.length >= MAX_BLOCKS) {
        throw new SyncError(`An announcement can have at most ${MAX_BLOCKS} blocks.`);
      }
      if (index !== null) {
        if (blocks[index]?.type !== action) throw new SyncError("That block no longer exists.");
        blocks.splice(index, 1);
        if (interaction.fields.getCheckbox("remove")) break;
      }

      let block: Block;
      if (action === Actions.text) {
        block = { type: "text", text: value("text") };
        if (!block.text) throw new SyncError("Write some text, or tick **Remove this block**.");
      } else if (action === Actions.media) {
        const links = value("links").split(/\s+/).filter(Boolean).map((link) => optionalUrl(link, "Each link")!);
        const urls = [...links, ...uploaded("files", "media")];
        if (!urls.length) throw new SyncError("Upload or link at least one image or video.");
        if (urls.length > MAX_MEDIA_PER_BLOCK) {
          throw new SyncError(`A block holds at most ${MAX_MEDIA_PER_BLOCK} images and videos. Add another block for more.`);
        }
        block = { type: "media", urls };
      } else {
        block = { type: "divider", line: interaction.fields.getCheckbox("line") };
      }
      const position = Number(interaction.fields.getStringSelectValues("position")[0] ?? blocks.length);
      blocks.splice(Math.min(position, blocks.length), 0, block);
      break;
    }
    case Actions.customColor: {
      const hex = value("hex").replace(/^#/, "");
      if (!/^[0-9a-f]{6}$/i.test(hex)) throw new SyncError("Use a 6-digit hex color, like `#ff7a00`.");
      content.color = parseInt(hex, 16);
      break;
    }
    default:
      return;
  }

  if (textLength(content) > MAX_TEXT_LENGTH) {
    throw new SyncError(`That would make the announcement longer than the limit of ${MAX_TEXT_LENGTH} characters.`);
  }
  draft.content = content;
  for (const file of newUploads) draft.uploads.set(urlKey(file.url), file);

  if (interaction.isFromMessage()) await interaction.update(renderBuilder(draft));
}

function checkUpload(file: Attachment, kind: "image" | "media", sizeLimit: number) {
  const type = file.contentType ?? "";
  if (kind === "image" && !type.startsWith("image/")) throw new SyncError(`${file.name} isn't an image.`);
  if (kind === "media" && !type.startsWith("image/") && !type.startsWith("video/")) {
    throw new SyncError(`${file.name} isn't an image or video.`);
  }
  if (file.size > sizeLimit) {
    const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
    throw new SyncError(
      `${file.name} is ${mb(file.size)} MB, but I can only upload up to ${mb(sizeLimit)} MB here. Upload it somewhere else and paste a link instead.`,
    );
  }
}

function optionalUrl(value: string, name: string) {
  if (!value) return undefined;
  if (!/^https?:\/\/\S+$/.test(value)) throw new SyncError(`${name} must start with \`http://\` or \`https://\`.`);
  return value;
}

/** Discord CDN links carry expiring query parameters, so compare them without those. */
function urlKey(url: string) {
  try {
    const { origin, pathname } = new URL(url);
    return origin + pathname;
  } catch {
    return url;
  }
}

/**
 * The message to send, with media pointing at attachments: new uploads are re-uploaded (their links
 * expire), and an edited announcement keeps the attachments it still uses.
 */
function finalMessage(draft: Draft) {
  const files: AttachmentPayload[] = [];
  const keep = new Set<Attachment>();
  const existing = draft.target.mode === "edit" ? [...draft.target.message.attachments.values()] : [];

  const attach = (url: string) => {
    const key = urlKey(url);
    const upload = draft.uploads.get(key);
    if (upload) {
      const fallback = upload.contentType?.startsWith("video/") ? ".mp4" : ".png";
      const name = `${randomUUID().slice(0, 8)}${extname(upload.name).toLowerCase() || fallback}`;
      files.push({ attachment: upload.url, name });
      return `attachment://${name}`;
    }
    const kept = existing.find((attachment) => urlKey(attachment.url) === key);
    if (kept) {
      keep.add(kept);
      return `attachment://${kept.name}`;
    }
    return url;
  };

  const content: AnnouncementContent = {
    ...draft.content,
    thumbnail: draft.content.thumbnail && attach(draft.content.thumbnail),
    blocks: draft.content.blocks.map((block) => (block.type === "media" ? { ...block, urls: block.urls.map(attach) } : block)),
  };
  const components = [
    ...(content.ping ? [textDisplay(content.ping)] : []),
    renderAnnouncement(content, timestampFor(draft)),
  ];
  return { content, components, files, keep: [...keep] };
}

async function postDraft(interaction: ButtonInteraction<"cached">, draft: Draft) {
  if (!isStaff(interaction)) throw new SyncError("Only staff can post announcements.");
  if (!hasContent(draft.content)) throw new SyncError("Add a title or some text first.");

  const { target } = draft;
  const channel = target.mode === "post" ? target.channel : (target.message.channel as AnnounceChannel);
  const message = finalMessage(draft);
  checkPermissions(interaction.member, channel, {
    files: message.files.length > 0,
    ping: target.mode === "post" ? target.ping : null,
  });

  await interaction.deferUpdate();
  let result: string;
  try {
    result =
      target.mode === "post"
        ? await sendAnnouncement(interaction, target, message)
        : await editAnnouncement(target.message, message);
  } catch (error) {
    // Keep the draft so nothing is lost; the staff member can try again.
    console.warn("Failed to post announcement:", error);
    await interaction.followUp({
      content:
        "Couldn't post the announcement. Check my permissions in that channel, and that every image and video link works, then try again.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  clearTimeout(draft.expiry);
  drafts.delete(draft.id);
  await interaction.editReply({ components: [textDisplay(result)] });
}

type FinalMessage = ReturnType<typeof finalMessage>;

async function sendAnnouncement(
  interaction: ButtonInteraction<"cached">,
  target: Extract<Draft["target"], { mode: "post" }>,
  { content, components, files }: FinalMessage,
) {
  const { channel, ping, publish } = target;
  const sent = await channel.send({
    components,
    files,
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: !ping ? { parse: [] } : ping.id === channel.guildId ? { parse: ["everyone"] } : { roles: [ping.id] },
  });
  announcements.add({
    messageId: sent.id,
    guildId: channel.guildId,
    channelId: channel.id,
    createdBy: interaction.user.id,
    content: JSON.stringify(content),
  });

  let published = "";
  if (publish) {
    published = await sent.crosspost().then(
      () => " and published it to following servers",
      (error) => {
        console.warn("Failed to publish announcement:", error);
        return ", but couldn't publish it to following servers";
      },
    );
  }
  return `Posted the announcement in ${channel}${published}: ${sent.url}`;
}

async function editAnnouncement(message: Message<true>, { content, components, files, keep }: FinalMessage) {
  // Announcements posted as embeds are switched over, which needs their text and embeds cleared.
  const convert = message.flags.has(MessageFlags.IsComponentsV2) ? {} : { content: null, embeds: [] };
  // Listing the attachments to keep drops ones the announcement no longer uses.
  const edited = await message.edit({
    ...convert,
    components,
    files,
    attachments: keep,
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  });
  announcements.setContent(message.id, JSON.stringify(content));
  // Edits to a published message reach following servers on their own.
  return `Updated the announcement: ${edited.url}`;
}

function pingText(role: Role) {
  return role.id === role.guild.id ? "@everyone" : role.toString();
}
