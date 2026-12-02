import {
    ActionRowBuilder, ButtonBuilder, ButtonStyle, ChannelType, ComponentType, EmbedBuilder, MessageFlags,
    PermissionFlagsBits, SlashCommandBuilder,
} from 'discord.js';
import { logger } from '../../utils/logger.js';
import { ErrorTypes, replyUserError } from '../../utils/errorHandler.js';
import { THEMES, COLOR_KEYS, COLOR_LABELS } from '../../utils/welcome/themes.js';
import { loadConfig, saveConfig, resetConfig, setColors, textFields, applyText, TEXT_TYPES } from '../../utils/welcome/config.js';
import { saveBackground, removeBackground } from '../../utils/welcome/card.js';
import { accentColor, buildMessage, describeResult, renderPreview, sendDm, sendKind } from '../../utils/welcome/deliver.js';
import { askModal, openDashboard } from '../../utils/welcome/dashboard.js';

const MAX_BACKGROUND_BYTES = 8 * 1024 * 1024;

const themeChoices = Object.entries(THEMES).map(([value, t]) => ({ name: t.name, value }));
const colorChoices = COLOR_KEYS.map((value) => ({ name: COLOR_LABELS[value], value }));
const typeChoices = Object.entries(TEXT_TYPES).map(([value, name]) => ({ name, value }));
const cardChoices = typeChoices.filter((c) => c.value !== 'dm');

const data = new SlashCommandBuilder()
    .setName('welcome')
    .setDescription('Configure the premium welcome system')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addSubcommand((s) => s.setName('setup').setDescription('Turn on welcomes and choose the channel')
        .addChannelOption((o) => o.setName('channel').setDescription('Channel for welcome messages').addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true))
        .addStringOption((o) => o.setName('message').setDescription('Message text. Placeholders: {user} {username} {server} {membercount}').setMaxLength(1500))
        .addBooleanOption((o) => o.setName('ping').setDescription('Ping the new member'))
        .addStringOption((o) => o.setName('theme').setDescription('Starting theme').addChoices(...themeChoices)))
    .addSubcommand((s) => s.setName('customize').setDescription('Open the dashboard with live preview'))
    .addSubcommand((s) => s.setName('theme').setDescription('Switch the card theme')
        .addStringOption((o) => o.setName('theme').setDescription('Theme').setRequired(true).addChoices(...themeChoices)))
    .addSubcommand((s) => s.setName('color').setDescription('Change one colour of the current theme')
        .addStringOption((o) => o.setName('element').setDescription('What to colour').setRequired(true).addChoices(...colorChoices))
        .addStringOption((o) => o.setName('hex').setDescription('Hex colour like #FFB6D5, or "reset"').setRequired(true).setMaxLength(7)))
    .addSubcommand((s) => s.setName('message').setDescription('Edit message text in a form')
        .addStringOption((o) => o.setName('type').setDescription('Which message').setRequired(true).addChoices(...typeChoices)))
    .addSubcommand((s) => s.setName('background').setDescription('Upload or remove a custom card background')
        .addAttachmentOption((o) => o.setName('image').setDescription('PNG, JPG, WEBP or GIF, up to 8 MB (best at 1000x460)'))
        .addBooleanOption((o) => o.setName('remove').setDescription('Remove the uploaded background')))
    .addSubcommand((s) => s.setName('preview').setDescription('Preview exactly what members will see')
        .addStringOption((o) => o.setName('type').setDescription('Which card').addChoices(...cardChoices)))
    .addSubcommand((s) => s.setName('test').setDescription('Send a real test message using your account')
        .addStringOption((o) => o.setName('type').setDescription('Which message').addChoices(...typeChoices)))
    .addSubcommand((s) => s.setName('reset').setDescription('Reset the welcome system')
        .addStringOption((o) => o.setName('scope').setDescription('What to reset').addChoices(
            { name: 'Design and texts (keeps channels and features)', value: 'design' },
            { name: 'Everything', value: 'all' })));

/** Replies with a titled embed and a card preview. */
async function replyWithPreview(interaction, cfg, title, description, kind = 'welcome') {
    const file = await renderPreview(cfg, kind, interaction.member);
    const embed = new EmbedBuilder().setColor(accentColor(cfg)).setTitle(title).setDescription(description).setImage('attachment://preview.png');
    return interaction.editReply({ content: null, embeds: [embed], files: [file], components: [] });
}

const fail = (interaction, type, message) => replyUserError(interaction, { type, message });

// ---------- subcommands ----------
const handlers = {
    async setup(interaction) {
        const { guild, client, options } = interaction;
        const channel = options.getChannel('channel', true);
        const missing = channel.permissionsFor(guild.members.me)?.missing([
            PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, PermissionFlagsBits.AttachFiles,
        ]) ?? [];
        if (missing.length) return fail(interaction, ErrorTypes.PERMISSION, `I need these permissions in ${channel}: ${missing.join(', ')}.`);

        const cfg = await loadConfig(client, guild.id);
        cfg.enabled = true;
        cfg.channelId = channel.id;
        const message = options.getString('message');
        const ping = options.getBoolean('ping');
        const theme = options.getString('theme');
        if (message?.trim()) cfg.text.message = message.trim();
        if (ping !== null) cfg.ping = ping;
        if (theme) cfg.theme = theme;
        await saveConfig(client, guild.id, cfg);
        logger.info(`[Welcome] Setup by ${interaction.user.tag} in ${guild.name} (${guild.id})`);

        await replyWithPreview(interaction, cfg, 'Welcome system ready', `Welcome messages will be posted in ${channel}.\nUse **/welcome customize** to change colours, layout, text and more.`);
    },

    async customize(interaction) {
        return openDashboard(interaction, interaction.client);
    },

    async theme(interaction) {
        const { guild, client, options } = interaction;
        const cfg = await loadConfig(client, guild.id);
        cfg.theme = options.getString('theme', true);
        await saveConfig(client, guild.id, cfg);
        await replyWithPreview(interaction, cfg, `Theme set to ${THEMES[cfg.theme].name}`, 'Your colour customisations for each theme are kept.');
    },

    async color(interaction) {
        const { guild, client, options } = interaction;
        const key = options.getString('element', true);
        const cfg = await loadConfig(client, guild.id);
        const errors = setColors(cfg, { [key]: options.getString('hex', true) });
        if (errors.length) return fail(interaction, ErrorTypes.VALIDATION, errors.join('\n'));
        await saveConfig(client, guild.id, cfg);
        await replyWithPreview(interaction, cfg, `${COLOR_LABELS[key]} updated`, `Applied to the **${THEMES[cfg.theme].name}** theme.`);
    },

    async background(interaction) {
        const { guild, client, options } = interaction;
        const cfg = await loadConfig(client, guild.id);

        if (options.getBoolean('remove')) {
            await removeBackground(guild.id);
            cfg.background.useImage = false;
            await saveConfig(client, guild.id, cfg);
            return replyWithPreview(interaction, cfg, 'Background removed', 'The theme gradient is used again.');
        }

        const file = options.getAttachment('image');
        if (!file) return fail(interaction, ErrorTypes.VALIDATION, 'Attach an image, or set **remove** to true.');
        if (!file.contentType?.startsWith('image/')) return fail(interaction, ErrorTypes.VALIDATION, 'That file is not an image.');
        if (file.size > MAX_BACKGROUND_BYTES) return fail(interaction, ErrorTypes.VALIDATION, 'The image is larger than 8 MB.');

        try {
            const response = await fetch(file.url);
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            await saveBackground(guild.id, Buffer.from(await response.arrayBuffer()));
        } catch (error) {
            logger.warn(`[Welcome] Background upload failed in ${guild.id}: ${error.message}`);
            return fail(interaction, ErrorTypes.VALIDATION, 'I could not read that image. Try a PNG, JPG or WEBP file.');
        }
        cfg.background.useImage = true;
        await saveConfig(client, guild.id, cfg);
        await replyWithPreview(interaction, cfg, 'Background updated', 'Tip: lower the panel opacity in **/welcome customize** to show more of your image.');
    },

    async preview(interaction) {
        const { guild, client, options } = interaction;
        const cfg = await loadConfig(client, guild.id);
        const kind = options.getString('type') ?? 'welcome';
        const payload = await buildMessage(cfg, kind, interaction.member);
        await interaction.editReply({ ...payload, content: payload.content ?? null });
    },

    async test(interaction) {
        const { guild, client, options } = interaction;
        const cfg = await loadConfig(client, guild.id);
        const type = options.getString('type') ?? 'welcome';
        const result = type === 'dm'
            ? await sendDm(client, interaction.member, { force: true, cfg })
            : await sendKind(client, interaction.member, type, { force: true, cfg });
        await interaction.editReply({ content: describeResult(result, type) });
    },

    async reset(interaction) {
        const { guild, client, options } = interaction;
        const scope = options.getString('scope') ?? 'design';
        const buttons = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('wr:yes').setLabel('Confirm reset').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('wr:no').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
        );
        const prompt = await interaction.editReply({
            content: scope === 'all'
                ? 'This resets **everything**, including channels, features and auto roles.'
                : 'This resets theme, layout, colours and message text. Channels and features are kept.',
            components: [buttons],
        });
        const choice = await prompt
            .awaitMessageComponent({ componentType: ComponentType.Button, filter: (i) => i.user.id === interaction.user.id, time: 30_000 })
            .catch(() => null);
        if (!choice || choice.customId === 'wr:no') {
            return interaction.editReply({ content: choice ? 'Reset cancelled.' : 'Timed out. Nothing was changed.', components: [] });
        }
        await choice.deferUpdate();
        const cfg = resetConfig(await loadConfig(client, guild.id), scope);
        await saveConfig(client, guild.id, cfg);
        if (scope === 'all') await removeBackground(guild.id);
        await replyWithPreview(interaction, cfg, 'Reset complete', scope === 'all' ? 'Run **/welcome setup** to turn welcomes back on.' : 'Design and texts are back to the defaults.');
    },
};

/** /welcome message opens a modal, so it must answer before any deferral. */
async function handleMessage(interaction) {
    const { guild, client, options } = interaction;
    const type = options.getString('type', true);
    const cfg = await loadConfig(client, guild.id);
    const result = await askModal(interaction, `msg-${type}`, `Edit ${TEXT_TYPES[type].toLowerCase()} text`, textFields(cfg, type), 'reply');
    if (!result) return;

    const errors = applyText(cfg, type, result.values);
    if (errors.length) return result.submit.editReply({ content: errors.join('\n') });
    await saveConfig(client, guild.id, cfg);

    const file = await renderPreview(cfg, type === 'dm' ? 'welcome' : type, interaction.member);
    const embed = new EmbedBuilder().setColor(accentColor(cfg)).setTitle(`${TEXT_TYPES[type]} text saved`).setImage('attachment://preview.png');
    await result.submit.editReply({ embeds: [embed], files: [file] });
}

export default {
    data,

    async execute(interaction) {
        const { guild } = interaction;
        if (!guild) return interaction.reply({ content: 'Use this command inside a server.', flags: MessageFlags.Ephemeral });
        if (!interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
            return interaction.reply({ content: 'You need the **Manage Server** permission to use `/welcome`.', flags: MessageFlags.Ephemeral });
        }

        const sub = interaction.options.getSubcommand();
        try {
            if (sub === 'message') return await handleMessage(interaction);
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
            await handlers[sub](interaction);
        } catch (error) {
            logger.error(`[Welcome] /welcome ${sub} failed in ${guild.id}:`, error);
            await replyUserError(interaction, { type: ErrorTypes.UNKNOWN, message: 'Something went wrong. Please try again.' }).catch(() => {});
        }
    },
};
