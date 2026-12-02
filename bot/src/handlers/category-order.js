'use strict';

const { ChannelType } = require('discord.js');

// Category ordering shared by Wolf.create, journal rebalancing and Active Journals.
//
// Reorders go out as one bulk position update for every category, computed from the
// order Discord shows. Moving categories one at a time with absolute positions goes wrong:
// each move shifts the indexes of everything below it, so the next target is stale
// (feedback #109: journal categories ended up between old game categories after Wolf.create).
//
// Discord's audit log doesn't record position changes, so these logs (and the position
// watcher in werewolf-bot.js) are the only record of who moved a category where.

const ACTIVE_JOURNALS_CATEGORY = 'Active Journals';
// channelUpdate events this soon after a bot reorder are treated as caused by it
const BOT_REORDER_MEMORY_MS = 15 * 1000;

const isJournalCategory = (channel) =>
    channel?.type === ChannelType.GuildCategory &&
    typeof channel.name === 'string' &&
    (channel.name === 'Journals' || channel.name.startsWith('Journals (') || channel.name === ACTIVE_JOURNALS_CATEGORY);

// Snowflakes are numeric strings: compare by length, then lexically
const compareIds = (a, b) => (a.length !== b.length ? a.length - b.length : (a < b ? -1 : a > b ? 1 : 0));

// Discord shows categories by position, ties broken by id
const compareCategories = (a, b) => {
    const pa = a.rawPosition ?? a.position ?? 0;
    const pb = b.rawPosition ?? b.position ?? 0;
    return pa !== pb ? pa - pb : compareIds(String(a.id), String(b.id));
};

// Active Journals first, then the archive categories alphabetically
const compareJournalCategories = (a, b) => {
    if (a.name === ACTIVE_JOURNALS_CATEGORY) return -1;
    if (b.name === ACTIVE_JOURNALS_CATEGORY) return 1;
    return a.name.localeCompare(b.name);
};

module.exports = {

isJournalCategory,

logJournal(guild, text) {
    console.log(`📔 [${guild?.name ?? guild?.id ?? 'unknown server'}] ${text}`);
},

getSortedCategories(guild) {
    return [...guild.channels.cache.filter(channel => channel.type === ChannelType.GuildCategory).values()]
        .sort(compareCategories);
},

// "0 General | 1 Game 561 | 2 📔Journals (1-K) | ..." - journal categories flagged
describeCategoryOrder(guild, categories = this.getSortedCategories(guild)) {
    return categories
        .map((category, index) => `${index} ${isJournalCategory(category) ? '📔' : ''}${category.name}`)
        .join(' | ');
},

wasCategoryReorderedByBot(guildId) {
    const at = this.botCategoryReorders?.get(guildId);
    return Boolean(at && Date.now() - at < BOT_REORDER_MEMORY_MS);
},

// Moves `moving` (in that order) directly before or after `anchor`, in one bulk update.
// Returns true if anything moved.
async moveCategories(guild, moving, { before = null, after = null }, reason) {
    const anchor = before || after;
    const movingIds = new Set(moving.map(category => category.id));
    if (!anchor || movingIds.has(anchor.id)) {
        throw new Error(`moveCategories needs an anchor outside the moved categories (${reason})`);
    }

    const current = this.getSortedCategories(guild);
    const order = current.filter(category => !movingIds.has(category.id));
    const anchorIndex = order.findIndex(category => category.id === anchor.id);
    if (anchorIndex === -1) {
        console.warn(`⚠️ [${guild.name}] ${reason}: anchor category "${anchor.name}" not found - leaving categories where they are`);
        return false;
    }
    order.splice(before ? anchorIndex : anchorIndex + 1, 0, ...moving);

    const movingNames = moving.map(category => `"${category.name}"`).join(', ');
    const where = `${before ? 'before' : 'after'} "${anchor.name}"`;
    if (order.every((category, index) => current[index]?.id === category.id)) {
        this.logJournal(guild, `${reason}: ${movingNames} already ${where}`);
        return false;
    }

    this.logJournal(guild, `${reason}: moving ${movingNames} ${where}`);
    this.logJournal(guild, `  category order before: ${this.describeCategoryOrder(guild, current)}`);

    if (!this.botCategoryReorders) this.botCategoryReorders = new Map();
    this.botCategoryReorders.set(guild.id, Date.now());
    await guild.channels.setPositions(order.map((category, index) => ({ channel: category.id, position: index })));

    this.logJournal(guild, `  category order after:  ${this.describeCategoryOrder(guild)}`);
    return true;
},

// Wolf.create: put the new game category above the earlier games and the journal
// categories right under it.
async positionNewGameCategories(guild, gameCategory, serverId, config) {
    const categories = this.getSortedCategories(guild);

    // Earlier games are found by the category ids on `games`, so renamed categories
    // ("Game 560 - Mountainous 3") still count. The name match covers categories the
    // games table doesn't know about.
    const gameRows = await this.db.query(
        'SELECT category_id FROM games WHERE server_id = $1 AND category_id IS NOT NULL',
        [serverId]
    );
    const knownGameCategoryIds = new Set(gameRows.rows.map(row => row.category_id));
    const looksLikeGameCategory = (category) => config.game_name
        ? category.name.includes(`${config.game_name} Game`)
        : /^Game \d+\b/.test(category.name);
    const topEarlierGame = categories.find(category =>
        category.id !== gameCategory.id &&
        (knownGameCategoryIds.has(category.id) || looksLikeGameCategory(category))
    );

    const journalCategories = categories.filter(isJournalCategory).sort(compareJournalCategories);
    const moving = [gameCategory, ...journalCategories];

    if (topEarlierGame) {
        return this.moveCategories(guild, moving, { before: topEarlierGame }, `Wolf.create (${gameCategory.name})`);
    }
    if (journalCategories.length > 0) {
        // First game on the server: leave the game where Discord put it, journals under it
        this.logJournal(guild, `Wolf.create (${gameCategory.name}): no earlier game category found`);
        return this.moveCategories(guild, journalCategories, { after: gameCategory }, `Wolf.create (${gameCategory.name})`);
    }
    return false;
},

// Puts a journal category the bot just created next to the other journal categories,
// instead of at the bottom of the server where Discord creates it.
async placeNewJournalCategory(guild, category, { previous = null, existing = [] }, reason) {
    try {
        if (previous) {
            return await this.moveCategories(guild, [category], { after: previous }, reason);
        }
        const topExisting = this.getSortedCategories(guild)
            .find(other => other.id !== category.id && existing.some(e => e.id === other.id));
        if (topExisting) {
            return await this.moveCategories(guild, [category], { before: topExisting }, reason);
        }
        this.logJournal(guild, `${reason}: no other journal category to place "${category.name}" next to`);
        return false;
    } catch (error) {
        console.error(`Error positioning journal category "${category.name}" (${reason}):`, error);
        return false;
    }
},

};
